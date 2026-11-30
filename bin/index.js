'use strict';

const fs = require("fs");
const path = require("path");
const yargs = require("yargs");
const readline = require("readline");

const { exec } = require("child_process");
const { Sonnet } = require("@c6fc/sonnetry");
const { Jsonnet } = require("@hanazuki/node-jsonnet");

const subnetLayout = require("./subnet_layout.js");

const sonnetry = new Sonnet({
	renderPath: './render-npk',
	cleanBeforeRender: true
});

let computedQuotas;

async function deploy(skipInit, autoApprove) {

	let settings;
	const aws = sonnetry.aws;

	try {
		settings = JSON.parse(fs.readFileSync('./npk-settings.json'));
	} catch (e) {
		console.log(e);
		console.log("\n[!] Unable to open npk-settings.json. Does it exist?");
		return false;
	}

	const validatedSettings = {};

	// Check for invalid settings
	const allowedSettings = [
		'campaign_data_ttl',
		'campaign_max_price',
		'georestrictions',
		'route53Zone',
		'awsProfile',
		'criticalEventsSMS',
		'adminEmail',
		'sAMLMetadataFile',
		'sAMLMetadataUrl',
		'primaryRegion',
		'useRegions'
	];

	const badSettings = Object.keys(settings)
		.filter(e => allowedSettings.indexOf(e) < 0)
		.map(e => console.log(`[!] Invalid setting key [${e}] in npk-settings.json`));

	if (badSettings.length > 0) {
		console.log('[!] Fix your settings, then try again.');
		return false;
	}

	// Determine the route53 zone information.
	if (!!settings.route53Zone) {
		const route53 = new aws.Route53();
		let zone;

		try {
			zone = await route53.getHostedZone({
				Id: settings.route53Zone
			}).promise();

			validatedSettings.dnsBaseName = zone.HostedZone.Name.slice(0, -1)

			console.log("[+] Validated route53Zone");

		} catch(e) {
			console.log(`[!] Unable to retrieve hosted zone. ${e}`);
			return false;
		}
	}

	// Get AZ/Quota info
	Object.assign(validatedSettings, computedQuotas);

	const iam = new aws.IAM();

	try {
		await iam.getRole({
			RoleName: "AWSServiceRoleForEC2Spot"
		}).promise();
	} catch (e) {
		console.log(`[*] EC2 spot SLR is not present. Creating...`);

		try {
			await iam.createServiceLinkedRole({
				AWSServiceName: "spot.amazonaws.com"
			}).promise();
		} catch (e) {
			console.trace(e);
			console.log(`[!] Unable to create service linked role: ${e}`);
		}
	}

	try {
		await iam.getRole({
			RoleName: "AWSServiceRoleForEC2SpotFleet"
		}).promise();
	} catch (e) {
		console.log(`[*] EC2 spot fleet SLR is not present. Creating...`);

		try {
			await iam.createServiceLinkedRole({
				AWSServiceName: "spotfleet.amazonaws.com"
			}).promise();
		} catch (e) {
			console.trace(e);
			console.log(`[!] Unable to create service linked role: ${e}`);
		}
	}

	// On-Demand campaigns launch through EC2 Fleet, which has its own service linked role.
	try {
		await iam.getRole({
			RoleName: "AWSServiceRoleForEC2Fleet"
		}).promise();
	} catch (e) {
		console.log(`[*] EC2 fleet SLR is not present. Creating...`);

		try {
			await iam.createServiceLinkedRole({
				AWSServiceName: "ec2fleet.amazonaws.com"
			}).promise();
		} catch (e) {
			console.trace(e);
			console.log(`[!] Unable to create service linked role: ${e}`);
		}
	}

	Object.assign(validatedSettings, computedQuotas);

	// Runs here rather than in getAZsWithQuota() so that it only looks at the regions left
	// after 'useRegions' has been applied.
	const layout = await resolveSubnetLayouts(validatedSettings.regions);

	if (layout === false) {
		return false;
	}

	// An AZ that couldn't be given a subnet is dropped from the region entirely, so nothing
	// downstream (lambda env, npk_config.js) refers to a subnet that doesn't exist.
	validatedSettings.regions = layout.regions;
	validatedSettings.vpcCidr = subnetLayout.NPK_VPC_CIDR;
	validatedSettings.subnetCidrs = layout.subnetCidrs;

	console.log("\n[*] All prerequisites finished. Generating infrastructure configurations.");

	sonnetry.export('validatedSettings', validatedSettings);

	try {
		await sonnetry.render('terraform.jsonnet');
	} catch (e) {
		console.trace(e);
		console.log(`\n[!] Failed to generate NPK configurations.`);
		return false;
	}

	sonnetry.write();

	console.log(`[+] Configurations updated successfully. Preparing to deploy.`);

	try {
		sonnetry.apply(skipInit, autoApprove);
	} catch (e) {
		console.trace(e);
		console.log('\n[!] Failed to apply configuration.')
		return false;
	}	

	return true;
}

async function getAZsWithQuota() {

	const aws = sonnetry.aws;

	const result = {};

	// Generate region list. AZ's are done later to only capture those with appropriate quotas.
	const ec2 = new aws.EC2({ region: "us-east-1" });
	let regions;

	try {
		regions = await ec2.describeRegions().promise();

		regions = regions.Regions
			.filter(r => ["opt-in-not-required", "opted-in"].indexOf(r.OptInStatus) > -1)
			.map(r => r.RegionName);

	} catch (e) {
		console.log(`[!] Unable to retrieve region list. ${e}`);
		return false;
	}

	result.providerRegions = regions;

	console.log("[+] Retrieved all active regions");

	// Check quotas for all regions.
	const families = JSON.parse(fs.readFileSync('./jsonnet/gpu_instance_families.json'));

	// Spot and On-Demand are governed by separate quotas, so collect both.
	const quotaCodes = Object.keys(families).reduce((codes, family) => {
		[families[family].spotQuotaCode, families[family].onDemandQuotaCode].forEach((code) => {
			if (!!code && codes.indexOf(code) == -1) {
				codes.push(code);
			}
		});

		return codes;
	}, []);

	let maxQuota = 0;
	const regionQuotas = {};
	const quotaPromises = regions.reduce((quotas, region) => {
		const sq = new aws.ServiceQuotas({ region });

		quotaCodes.map(qc => {
			quotas.push(sq.getServiceQuota({
				ServiceCode: 'ec2',
				QuotaCode: qc
			}).promise().then((data) => {

				const q = data.Quota;
				if (q.Value > 0) {
					regionQuotas[region] ??= {};

					regionQuotas[region][q.QuotaCode] = q.Value;
					maxQuota = (q.Value > maxQuota) ? q.Value : maxQuota;
				}
			}).catch(e => {
				// A single quota code failing doesn't disqualify the region; regions with no
				// usable quota at all are dropped below when 'regionQuotas' is keyed off.
				console.log(`[-] Unable to get quota ${qc} for ${region}, but this isn't fatal.`);
			}));
		});

		return quotas;
	}, []);

	await Promise.all(quotaPromises);

	if (maxQuota == 0) {
		console.log("[!] You are permitted zero GPU instances (Spot or On-Demand) across all types and regions.");
		console.log("You cannot proceed without increasing your limits.");
		console.log("-> A limit of at least 4 is required for minimal capacity.");
		console.log("-> A limit of 40 is required to use the largest instances.");

		return false;
	}

	result.quotas = regionQuotas;
	
	console.log("[+] Retrieved quotas.");

	// Map instance types to GPU
	const instanceTypesToGpu = Object.keys(families).reduce((instances, gpu) => {
		Object.keys(families[gpu].instances).forEach(instanceType => {
			instances[instanceType] = gpu
		});
		return instances;
	}, {})

	const instanceAvailabilityInRegions = {};
	const offeringsPromises = regions.reduce((offerings, region) => {
		const ec2 = new aws.EC2({ region });

		offerings.push(describeAllInstanceTypeOfferings(ec2, {
			LocationType: "availability-zone",
			Filters: [
				{
					Name: "instance-type",
					Values: Object.keys(instanceTypesToGpu)
				}
			]
		}).then((instanceTypeOfferings) => {
			instanceTypeOfferings
				.map(offering => {
					const gpu = instanceTypesToGpu[offering.InstanceType];

					// Build up path
					instanceAvailabilityInRegions[gpu] ??= {};
					instanceAvailabilityInRegions[gpu][region] ??= {};
					instanceAvailabilityInRegions[gpu][region][offering.InstanceType] ??= [];
					instanceAvailabilityInRegions[gpu][region][offering.InstanceType].push(offering.Location);
				});
		}).catch(e => {
			console.log(`[-] Unable to get instance support for ${region}, but this isn't fatal. ${e}`);
			regions = regions.filter(r => r != region);
		}));

		return offerings;
	}, []);

	await Promise.all(offeringsPromises);

	// Every family is offered in several regions, so one with none means the lookups above
	// failed or came back short. It would be missing from the campaign builder, so say so here.
	Object.keys(families)
		.filter(gpu => !instanceAvailabilityInRegions[gpu])
		.forEach(gpu => {
			console.log(`[!] No region was found offering ${gpu} (${Object.keys(families[gpu].instances).join(", ")}).`);
			console.log(`    It won't be available in the campaign builder. Check for 'Unable to get instance support' above, then rerun.`);
		});

	result.familyRegions = instanceAvailabilityInRegions;

	console.log("[+] Retrieved per-region instance support.");

	result.onDemandPrices = await getOnDemandPrices(instanceAvailabilityInRegions);

	console.log("[+] Retrieved On-Demand prices.");

	// Retrieve availability zones for regions with appropriate quotas.
	const azs = {};
	const azPromises = Object.keys(regionQuotas).reduce((promises, region) => {
		const ec2 = new aws.EC2({ region });

		azs[region] = [];

		promises.push(ec2.describeAvailabilityZones().promise().then((data) => {
			data.AvailabilityZones
				.filter(a => a.State == "available")
				.filter(a => a.ZoneType == "availability-zone")
				.map(a => azs[region].push(a.ZoneName));
		}).catch(e => {
			console.log(`[-] Unable to get availability zones for ${region}, but this isn't fatal.`);
			regions = regions.filter(r => r != region);
		}));

		return promises;
	}, []);

	await Promise.all(azPromises);

	result.regions = azs;

	console.log("[+] Retrieved availability zones.");

	return result;
}

// Works out each region's subnet CIDRs from what is already deployed. See subnet_layout.js for
// the rules and for why a subnet's CIDR must never be recomputed.
//
// Unlike the lookups above, a failure here is fatal. Carrying on would mean treating a deployed
// region as fresh, which renumbers its subnets and forces Terraform to replace every one.
async function resolveSubnetLayouts(regions) {

	const aws = sonnetry.aws;

	const result = { regions: {}, subnetCidrs: {} };
	const failures = [];

	await Promise.all(Object.keys(regions).map(async (region) => {
		const azs = regions[region];

		try {
			const ec2 = new aws.EC2({ region });

			const vpcs = await ec2.describeVpcs({
				Filters: [{ Name: "tag:Name", Values: [subnetLayout.vpcName(region)] }]
			}).promise();

			const vpc = subnetLayout.selectNpkVpc(region, vpcs.Vpcs);
			const existing = (vpc === null) ? [] : subnetLayout.existingSubnets(region, await describeAllSubnets(ec2, vpc.VpcId));

			const plan = subnetLayout.planSubnetLayout({
				vpcCidr: subnetLayout.NPK_VPC_CIDR,
				azs,
				existing
			});

			if (plan.added.length > 0) {
				console.log(`[*] ${region}: ${(vpc === null) ? "new VPC" : "new AZ"} subnets `
					+ plan.added.map(az => `${az} ${plan.cidrs[az]}`).join(", "));
			}

			plan.skipped.forEach((az) => {
				console.log(`[!] ${region}: no free /${plan.prefix} left in ${subnetLayout.NPK_VPC_CIDR} for ${az}. `
					+ `Skipping that AZ; campaigns in ${region} will run in its other zones.`);
			});

			result.regions[region] = azs.filter(az => plan.skipped.indexOf(az) == -1);
			result.subnetCidrs[region] = plan.cidrs;

		} catch (e) {
			failures.push(region);
			console.log(`[!] Unable to work out the subnet layout for ${region}. ${e.message ?? e}`);
		}
	}));

	if (failures.length > 0) {
		console.log("[!] Refusing to continue: guessing a region's subnets would renumber the ones already deployed there.");
		return false;
	}

	console.log("[+] Resolved subnet layouts.");

	return result;
}

async function describeAllSubnets(ec2, vpcId) {
	const subnets = [];
	let nextToken;

	do {
		const page = await ec2.describeSubnets(Object.assign({
			Filters: [{ Name: "vpc-id", Values: [vpcId] }]
		}, nextToken ? { NextToken: nextToken } : {})).promise();

		subnets.push(...page.Subnets);
		nextToken = page.NextToken;
	} while (nextToken);

	return subnets;
}

// DescribeInstanceTypeOfferings is paginated. Follow NextToken so a response that runs past one
// page can't quietly drop instance types.
async function describeAllInstanceTypeOfferings(ec2, params) {
	const offerings = [];
	let nextToken;

	do {
		const page = await ec2.describeInstanceTypeOfferings(Object.assign({ MaxResults: 1000 }, params,
			nextToken ? { NextToken: nextToken } : {})).promise();

		offerings.push(...(page.InstanceTypeOfferings ?? []));
		nextToken = page.NextToken;
	} while (nextToken);

	return offerings;
}

// On-Demand rates are published, flat, and change rarely, so they're resolved once at deploy
// time and baked into the site config alongside QUOTAS and FAMILIES. The rate that actually
// governs spend is re-resolved server-side by execute_campaign when a campaign starts; this
// is only the estimate shown in the campaign builder.
async function getOnDemandPrices(familyRegions) {

	const aws = sonnetry.aws;

	// The Pricing API is only served from a few regions regardless of what's being priced.
	const pricing = new aws.Pricing({ region: "us-east-1" });

	// Only ask about instance types that are actually offered in a given region.
	const pairs = Object.keys(familyRegions).reduce((acc, gpu) => {
		Object.keys(familyRegions[gpu]).forEach((region) => {
			Object.keys(familyRegions[gpu][region]).forEach((instanceType) => {
				acc.push([region, instanceType]);
			});
		});

		return acc;
	}, []);

	const prices = {};
	const unpriced = [];

	// Chunked rather than fully parallel; the Pricing API throttles aggressively.
	const concurrency = 10;

	for (let i = 0; i < pairs.length; i += concurrency) {
		await Promise.all(pairs.slice(i, i + concurrency).map(async ([region, instanceType]) => {
			try {
				const products = await retryWhenThrottled(() => pricing.getProducts({
					ServiceCode: "AmazonEC2",
					Filters: [
						{ Type: "TERM_MATCH", Field: "instanceType", Value: instanceType },
						{ Type: "TERM_MATCH", Field: "regionCode", Value: region },
						{ Type: "TERM_MATCH", Field: "operatingSystem", Value: "Linux" },
						{ Type: "TERM_MATCH", Field: "tenancy", Value: "Shared" },
						{ Type: "TERM_MATCH", Field: "preInstalledSw", Value: "NA" },
						{ Type: "TERM_MATCH", Field: "capacitystatus", Value: "Used" }
					],
					MaxResults: 10
				}).promise());

				const price = parseOnDemandPrice(products.PriceList ?? []);

				if (price !== null) {
					prices[region] ??= {};
					prices[region][instanceType] = price;
				}
			} catch (e) {
				unpriced.push(`${instanceType} in ${region}`);
				console.log(`[-] Unable to price ${instanceType} in ${region}, but this isn't fatal. ${e.code ?? e.name}: ${e.message}`);
			}
		}));
	}

	// An unpriced size is left out of the campaign builder's On-Demand list for that region,
	// so a long list here means visibly fewer On-Demand options. Spot is unaffected.
	if (unpriced.length > 0) {
		console.log(`[!] ${unpriced.length} of ${pairs.length} On-Demand prices couldn't be retrieved. Those sizes won't be offered On-Demand in those regions.`);
	}

	return prices;
}

// The Pricing API rate-limits hard, and the SDK's default retries give up within about a
// second. That is the likely reason deploys left dozens of sizes unpriced; the error is now
// logged, so the deploy output shows whether it was. Only throttling is retried. Any other
// error is real and is raised at once.
async function retryWhenThrottled(call, attempts = 6) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await call();
		} catch (e) {
			const throttled = /Throttl|Rate exceeded|TooManyRequests|RequestLimitExceeded/i.test(`${e?.code} ${e?.message}`);

			if (!throttled || attempt >= attempts) {
				throw e;
			}

			// 0.5s, 1s, 2s, 4s, 8s, each with jitter so the chunk's calls don't retry in lockstep.
			const delay = 500 * (2 ** (attempt - 1)) * (0.5 + Math.random() / 2);
			await new Promise(resolve => setTimeout(resolve, delay));
		}
	}
}

// PriceList entries are JSON-encoded strings shaped as:
//   terms.OnDemand.<offerCode>.priceDimensions.<rateCode>.pricePerUnit.USD
function parseOnDemandPrice(priceList) {
	return priceList
		.map(entry => (typeof entry == "string") ? JSON.parse(entry) : entry)
		.reduce((cheapest, product) => {
			Object.values(product?.terms?.OnDemand ?? {}).forEach((offer) => {
				Object.values(offer?.priceDimensions ?? {}).forEach((dimension) => {
					const usd = parseFloat(dimension?.pricePerUnit?.USD);

					// Free-tier and $0 dimensions aren't the rate we're looking for.
					if (!!usd && (cheapest === null || usd < cheapest)) {
						cheapest = usd;
					}
				});
			});

			return cheapest;
		}, null);
}

async function configureInteractive() {

	const aws = sonnetry.aws;
	const inquirer = require('inquirer');

	let settings = {};
	if (fs.existsSync('npk-settings.json')) {
		settings = JSON.parse(fs.readFileSync('npk-settings.json'));
		console.log("[*] Loading existing settings.");
	}

	const ec2 = new aws.EC2();
	let regions = await ec2.describeRegions().promise()

	regions = regions.Regions
		.filter(e => e.OptInStatus != "not-opted-in")
		.map(e => e.RegionName)

	const route53 = new aws.Route53();
	let hostedZones = await route53.listHostedZones({
		MaxItems: "10"
	}).promise();

	if (hostedZones.HostedZones.isTruncated) {
		console.log("[!] You have too many Route53 Hosted Zones for interactive configurations. Sorry.");
		return false
	}

	hostedZones = hostedZones.HostedZones.map(e => Object.create({
		name: e.Name,
		value: e.Id.split('/')[2]
	}));
	hostedZones.unshift(new inquirer.Separator());
	hostedZones.unshift({
		name: "- None -",
		value: null
	});

	const questions = [{
			type: 'list',
			name: 'route53Zone',
			message: 'Use custom domain?',
			choices: hostedZones,
			default: settings.route53Zone ?? "- None -"
		}, {
			type: 'list',
			name: 'primaryRegion',
			message: 'Which region do you plan to use most?',
			choices: Object.keys(computedQuotas.regions),
			// choices: regions,
			default: settings.primaryRegion ?? "us-west-2"
		}, {
			type: 'checkbox',
			name: 'useRegions',
			message: 'Which regions would you like to use?',
			choices: Object.keys(computedQuotas.regions),
			validate: (input) => {
				return (input.length > 5 && !process.env?.ALLOW_UNLIMITED_REGIONS) ? "Select 5 or fewer." : true;
			},
			default: settings.useRegions ?? Object.keys(computedQuotas.regions)
		}, {
			type: 'input',
			name: 'adminEmail',
			message: 'What is the admin user\'s email address?',
			default: settings.adminEmail ?? ""
		}, {
			type: 'input',
			name: 'campaign_max_price',
			message: 'Max campaign price in USD:',
			default: 50,
			filter(value) {
				return value / 1;
			}
		}, {
			type: 'confirm',
			name: 'deploy',
			message: 'NPK is configured. Deploy now?',
			default: true
		}];

	// Remove the Route53 question if there are no zones.
	if (hostedZones.length == 2) {
		questions.shift();
	}

	await drainStdin(0);

	const answers = await inquirer.prompt(questions);

	const deployNow = answers.deploy;
	delete answers.deploy;

	if (!answers.useRegions.includes(answers.primaryRegion)) {
		answers.useRegions.push(answers.primaryRegion);
	}

	fs.writeFileSync('npk-settings.json', JSON.stringify(Object.assign(settings, answers), null, '\t'));

	await persistSettings(settings);

	if (!deployNow) {
		console.log("[-] Exiting on user command. Use 'npm run deploy' to deploy");
		process.exit(0);
	}
}

function drainStdin(duration) {
	return new Promise((success, failure) => {
		const onData = function() {};
		const onEnd = function() {
			process.stdin.removeListener('data', onData);
			process.stdin.removeListener('end', onEnd);
			return success();
		};

		process.stdin.on('data', onData);
		process.stdin.on('end', onEnd);

		setTimeout(onEnd, duration);
	});
}

function checkAWSProfile() { 
	if (fs.existsSync('./npk-settings.json')) {
		const settings = JSON.parse(fs.readFileSync('./npk-settings.json'));
		if (!!settings.awsProfile && process.env.AWS_PROFILE != settings.awsProfile) {
			process.env.AWS_PROFILE = settings.awsProfile;
			console.log("[+] You were about to deploy to the wrong profile. I've corrected it for you.");
		}
	}

	return true;
}

async function initializeSettings(argv) { 
	await sonnetry.bootstrap('c6fc_npk');
	if (!fs.existsSync('./npk-settings.json')) {
		const settingsContent = await sonnetry.getArtifact('npk-settings');
		if (!!settingsContent) {
			fs.writeFileSync('./npk-settings.json', settingsContent.toString());
			console.log('[+] Retrieved NPK settings from Sonnetry');
		} else {
			const s3 = new sonnetry.aws.S3();
			let bootstrap_bucket = await sonnetry.getBootstrapBucket();

			try {
				const settings = await s3.getObject({
					Bucket: bootstrap_bucket,
					Key: 'sonnetry/c6fc_npk/npk-settings.json'
				}).promise();

				fs.writeFileSync('./npk-settings.json', settings.Body);

				console.log('[+] Retrieved npk-settings.json from Sonnetry');
			} catch (e) {
				console.log('[-] No settings file found in Sonnetry. Will save after deploying.');
			}
		}
	}

	if (argv.interactive || !fs.existsSync('./npk-settings.json')) {
		await configureInteractive();
	}

	const settings = JSON.parse(fs.readFileSync('./npk-settings.json'));

	// Get the persisted SAML Metadata File
	if (!!settings.sAMLMetadataFile) {
		if (!fs.existsSync(settings.sAMLMetadataFile)) {
			const sAMLMetadataFileContent = await sonnetry.getArtifact('sAMLMetadataFile');

			if (!!sAMLMetadataFileContent) {
				fs.mkdirSync(path.dirname(settings.sAMLMetadataFile), { recursive: true });
				fs.writeFileSync(settings.sAMLMetadataFile, sAMLMetadataFileContent.toString());
				console.log('[+] Retrieved SAML metadata file from Sonnetry');
			}
		}
	}

	return settings;
}

async function persistSettings(settings) {
	await sonnetry.putArtifact('npk-settings', JSON.stringify(settings));

	// Get the persisted SAML Metadata File
	if (!!settings.sAMLMetadataFile) {
		const sAMLMetadataFileContent = fs.readFileSync(settings.sAMLMetadataFile);
		await sonnetry.putArtifact('sAMLMetadataFile', sAMLMetadataFileContent);
		console.log('[+] SAML metadata file saved to Sonnetry');
	}

	console.log('[+] NPK settings saved to Sonnetry');
}

function showHelloBanner() {
	console.log("***********************************************************");
	console.log(" Hello friend! Thanks for using NPK!");
	console.log("");
	console.log(" Need help, want to contribute, or want to brag about a win?");
	console.log(" Join us on Discord! [ https://discord.gg/w4G5k92czX ]");
	console.log("");
	console.log(" Sincerely, @c6fc");
	console.log("***********************************************************");
	console.log("");
}

function showHelpBanner() {
	console.log("[!] Deployment failed. If you're having trouble, hop in Discord for help.");
	console.log("--> NPK Official Discord: https://discord.gg/w4G5k92czX");
	console.log("");
	process.exit(1);
}

(async () => {

	yargs
		.usage("Syntax: $0 <command> [options]")
		.command("*", "Invalid command", (yargs) => {
			yargs
		}, (argv) => {
			console.log("[~] Invalid command.");
		})
		.command("deploy", "Deploys NPK", (yargs) => {
			return yargs.option('interactive', {
				alias: 'i',
				type: 'boolean',
				description: 'Configure NPK interactively before deployment.'
			}).option('skipInit', {
				alias: 's',
				type: 'boolean',
				description: 'Skip the Terraform Init phase. Useful for development.'
			}).option('autoApprove', {
				alias: 'y',
				type: 'boolean',
				description: 'Auto-approve Terraform changes. Useful for development.'
			});
		}, async (argv) => {

			showHelloBanner();
			checkAWSProfile();
			
			await sonnetry.auth();

			computedQuotas = await getAZsWithQuota();

			if (computedQuotas === false) {
				console.log(`[!] Unable to proceed.`);
				return false;
			}

			const settings = await initializeSettings(argv);

			if (!!settings?.useRegions) {
				Object.keys(computedQuotas.regions).map(r => { settings.useRegions.includes(r) || delete computedQuotas.regions[r] })
			}

			const success = await deploy(argv.skipInit, argv.autoApprove);

			if (!success) {
				showHelpBanner();
				return false;
			}

			await persistSettings(settings);

			console.log("\n[+] NPK successfully deployed. Happy hunting.");

		})
		.command("destroy", "Removes NPK and destroys all resources", (yargs) => {
			return yargs.option('interactive', {
				alias: 'i',
				type: 'boolean',
				description: 'Configure NPK interactively before deployment.'
			}).option('skipInit', {
				alias: 's',
				type: 'boolean',
				description: 'Skip the Terraform Init phase. Useful for development.'
			}).option('autoApprove', {
				alias: 'y',
				type: 'boolean',
				description: 'Auto-approve Terraform changes. Useful for development.'
			});
		}, async (argv) => {

			showHelloBanner();
			checkAWSProfile();
			
			await sonnetry.auth();

			computedQuotas = await getAZsWithQuota();

			if (computedQuotas === false) {
				console.log(`[!] Unable to proceed.`);
				return false;
			}

			const settings = await initializeSettings(argv);

			if (!!settings?.useRegions) {
				Object.keys(computedQuotas.regions).map(r => { settings.useRegions.includes(r) || delete computedQuotas.regions[r] })
			}

			const success = await sonnetry.destroy(argv.skipInit, argv.autoApprove);

			if (!success) {
				showHelpBanner();
				return false;
			}

			await persistSettings(settings);

			console.log("\n[+] NPK successfully destroyed. Until next time, Mr. Wick.");
		})
		.showHelpOnFail(false)
		.help("help")
		.argv;
})();
