'use strict';

// Tests for bin/subnet_layout.js. No dependencies: run with `npm test` or
// `node bin/subnet_layout.test.js`.

const assert = require("assert");
const layout = require("./subnet_layout.js");

const { NPK_VPC_CIDR, cidrsubnet, parseCidr, overlaps, planSubnetLayout } = layout;

// The layout vpc.libsonnet used before this change, and so the layout every deployed region
// has today: cidrsubnet(vpc, log2map[azCount], position).
const log2map = [0, 1, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 4, 4, 4, 4, 5];

function legacyLayout(azs) {
	return azs.map((az, i) => ({ az, cidr: cidrsubnet(NPK_VPC_CIDR, log2map[azs.length], i) }));
}

function zones(region, count) {
	return Array.from({ length: count }, (_, i) => region + String.fromCharCode(97 + i));
}

function assertNoOverlaps(cidrs) {
	const blocks = Object.entries(cidrs).map(([az, cidr]) => [az, parseCidr(cidr)]);

	blocks.forEach(([azA, a], i) => {
		blocks.slice(i + 1).forEach(([azB, b]) => {
			assert.ok(!overlaps(a, b), `${azA} ${cidrs[azA]} overlaps ${azB} ${cidrs[azB]}`);
		});
	});
}

function assertInsideVpc(cidrs) {
	const vpc = parseCidr(NPK_VPC_CIDR);

	Object.entries(cidrs).forEach(([az, cidr]) => {
		const block = parseCidr(cidr);
		assert.ok(block.base >= vpc.base && block.base + block.size <= vpc.base + vpc.size,
			`${az} ${cidr} is outside ${NPK_VPC_CIDR}`);
	});
}

// Every AZ that already had a subnet must come back with exactly the CIDR it had.
function assertKept(plan, existing) {
	existing.filter(s => s.az !== null).forEach((s) => {
		if (plan.cidrs[s.az] !== undefined) {
			assert.strictEqual(plan.cidrs[s.az], s.cidr, `${s.az} changed from ${s.cidr}`);
		}
	});
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

// --- IP math -----------------------------------------------------------------------------

test("cidrsubnet matches Terraform", () => {
	assert.strictEqual(cidrsubnet(NPK_VPC_CIDR, 0, 0), "172.21.16.0/20");
	assert.strictEqual(cidrsubnet(NPK_VPC_CIDR, 1, 1), "172.21.24.0/21");
	assert.strictEqual(cidrsubnet(NPK_VPC_CIDR, 2, 3), "172.21.28.0/22");
	assert.strictEqual(cidrsubnet(NPK_VPC_CIDR, 3, 3), "172.21.22.0/23");
	assert.strictEqual(cidrsubnet(NPK_VPC_CIDR, 4, 15), "172.21.31.0/24");
	assert.strictEqual(cidrsubnet("10.0.0.0/8", 8, 255), "10.255.0.0/16");
	assert.throws(() => cidrsubnet(NPK_VPC_CIDR, 2, 4));
});

test("parseCidr rejects malformed input", () => {
	assert.throws(() => parseCidr("172.21.16.0"));
	assert.throws(() => parseCidr("172.21.256.0/24"));
	assert.throws(() => parseCidr("172.21.16.1/24"));
	assert.throws(() => parseCidr(undefined));
	assert.deepStrictEqual(parseCidr("0.0.0.0/0"), { base: 0, prefix: 0, size: 2 ** 32 });
	assert.strictEqual(parseCidr("255.255.255.255/32").base, 2 ** 32 - 1);
});

test("overlaps", () => {
	assert.ok(overlaps(parseCidr("172.21.20.0/22"), parseCidr("172.21.22.0/23")));
	assert.ok(!overlaps(parseCidr("172.21.20.0/22"), parseCidr("172.21.24.0/22")));
	assert.ok(overlaps(parseCidr("172.21.16.0/20"), parseCidr("172.21.31.0/24")));
});

// --- Nothing moves in a deployed region --------------------------------------------------

test("every legacy layout (1-16 AZs) comes back unchanged", () => {
	for (let n = 1; n <= 16; n++) {
		const azs = zones("xx-test-1", n);
		const existing = legacyLayout(azs);
		const plan = planSubnetLayout({ azs, existing });

		assert.deepStrictEqual(plan.cidrs, Object.fromEntries(existing.map(s => [s.az, s.cidr])), `n=${n}`);
		assert.deepStrictEqual(plan.added, [], `n=${n}`);
		assert.deepStrictEqual(plan.skipped, [], `n=${n}`);
	}
});

test("eu-west-2 as it stands now (4 x /23) is unchanged", () => {
	const existing = [
		{ az: "eu-west-2a", cidr: "172.21.16.0/23" },
		{ az: "eu-west-2b", cidr: "172.21.18.0/23" },
		{ az: "eu-west-2c", cidr: "172.21.20.0/23" },
		{ az: "eu-west-2d", cidr: "172.21.22.0/23" }
	];

	const plan = planSubnetLayout({ azs: ["eu-west-2a", "eu-west-2b", "eu-west-2c", "eu-west-2d"], existing });

	assert.deepStrictEqual(plan.cidrs, {
		"eu-west-2a": "172.21.16.0/23",
		"eu-west-2b": "172.21.18.0/23",
		"eu-west-2c": "172.21.20.0/23",
		"eu-west-2d": "172.21.22.0/23"
	});
	assert.deepStrictEqual(plan.added, []);
});

test("existing subnets are matched by AZ, not by order", () => {
	const azs = zones("xx-test-1", 3);
	const existing = legacyLayout(azs).reverse();
	const plan = planSubnetLayout({ azs, existing });

	assertKept(plan, existing);
	assert.deepStrictEqual(plan.added, []);
});

// --- The three transitions that used to resize every subnet ------------------------------

test("3 -> 4: eu-west-2 gaining eu-west-2d", () => {
	const azs = ["eu-west-2a", "eu-west-2b", "eu-west-2c"];
	const existing = legacyLayout(azs);

	assert.deepStrictEqual(existing.map(s => s.cidr), ["172.21.16.0/22", "172.21.20.0/22", "172.21.24.0/22"]);

	const plan = planSubnetLayout({ azs: [...azs, "eu-west-2d"], existing });

	assertKept(plan, existing);
	assert.strictEqual(plan.cidrs["eu-west-2d"], "172.21.28.0/22");
	assert.deepStrictEqual(plan.added, ["eu-west-2d"]);
	assert.deepStrictEqual(plan.skipped, []);
	assertNoOverlaps(plan.cidrs);

	// What the old formula gave eu-west-2d: the block that collided with eu-west-2b.
	assert.ok(overlaps(parseCidr(cidrsubnet(NPK_VPC_CIDR, log2map[4], 3)), parseCidr("172.21.20.0/22")));
});

test("1 -> 2", () => {
	const existing = legacyLayout(["xx-test-1a"]);

	assert.deepStrictEqual(existing.map(s => s.cidr), ["172.21.16.0/21"]);

	const plan = planSubnetLayout({ azs: ["xx-test-1a", "xx-test-1b"], existing });

	assert.deepStrictEqual(plan.cidrs, { "xx-test-1a": "172.21.16.0/21", "xx-test-1b": "172.21.24.0/21" });
	assert.deepStrictEqual(plan.skipped, []);
});

test("7 -> 8", () => {
	const azs = zones("xx-test-1", 7);
	const existing = legacyLayout(azs);

	assert.ok(existing.every(s => s.cidr.endsWith("/23")));

	const plan = planSubnetLayout({ azs: [...azs, "xx-test-1h"], existing });

	assertKept(plan, existing);
	assert.strictEqual(plan.cidrs["xx-test-1h"], "172.21.30.0/23");
	assert.deepStrictEqual(plan.skipped, []);
	assertNoOverlaps(plan.cidrs);
});

test("adding one AZ to any legacy layout keeps the rest and never overlaps", () => {
	for (let n = 1; n <= 15; n++) {
		const azs = zones("xx-test-1", n + 1);
		const existing = legacyLayout(azs.slice(0, n));
		const plan = planSubnetLayout({ azs, existing });

		assertKept(plan, existing);
		assert.deepStrictEqual(plan.added, [azs[n]], `n=${n}`);
		assert.strictEqual(parseCidr(plan.cidrs[azs[n]]).prefix, parseCidr(existing[0].cidr).prefix, `n=${n}`);
		assertNoOverlaps(plan.cidrs);
		assertInsideVpc(plan.cidrs);
	}
});

// --- Fresh regions -----------------------------------------------------------------------

test("fresh region gets /24s by position", () => {
	const azs = zones("xx-test-1", 6);
	const plan = planSubnetLayout({ azs, existing: [] });

	assert.deepStrictEqual(plan.cidrs, Object.fromEntries(azs.map((az, i) => [az, cidrsubnet(NPK_VPC_CIDR, 4, i)])));
	assert.strictEqual(plan.cidrs["xx-test-1a"], "172.21.16.0/24");
	assert.strictEqual(plan.cidrs["xx-test-1f"], "172.21.21.0/24");
	assert.deepStrictEqual(plan.added, azs);
	assert.strictEqual(plan.prefix, 24);
});

test("fresh layout doesn't depend on how many AZs the region has", () => {
	for (let n = 1; n < 16; n++) {
		const smaller = planSubnetLayout({ azs: zones("xx-test-1", n), existing: [] });
		const larger = planSubnetLayout({ azs: zones("xx-test-1", n + 1), existing: [] });

		Object.keys(smaller.cidrs).forEach((az) => {
			assert.strictEqual(larger.cidrs[az], smaller.cidrs[az], `n=${n} ${az}`);
		});
	}
});

test("fresh region that later gains an AZ", () => {
	const azs = zones("xx-test-1", 3);
	const first = planSubnetLayout({ azs, existing: [] });
	const existing = azs.map(az => ({ az, cidr: first.cidrs[az] }));
	const plan = planSubnetLayout({ azs: [...azs, "xx-test-1d"], existing });

	assertKept(plan, existing);
	assert.strictEqual(plan.cidrs["xx-test-1d"], "172.21.19.0/24");
});

test("a VPC with no NPK subnets is laid out like a fresh one, around anything else in it", () => {
	const plan = planSubnetLayout({
		azs: zones("xx-test-1", 3),
		existing: [{ az: null, cidr: "172.21.17.0/24" }]
	});

	assert.deepStrictEqual(plan.cidrs, {
		"xx-test-1a": "172.21.16.0/24",
		"xx-test-1b": "172.21.18.0/24",
		"xx-test-1c": "172.21.19.0/24"
	});
});

// --- No room -----------------------------------------------------------------------------

test("3 -> 5: one new AZ fits, the other is skipped", () => {
	const azs = zones("xx-test-1", 3);
	const existing = legacyLayout(azs);
	const plan = planSubnetLayout({ azs: [...azs, "xx-test-1d", "xx-test-1e"], existing });

	assertKept(plan, existing);
	assert.strictEqual(plan.cidrs["xx-test-1d"], "172.21.28.0/22");
	assert.strictEqual(plan.cidrs["xx-test-1e"], undefined);
	assert.deepStrictEqual(plan.added, ["xx-test-1d"]);
	assert.deepStrictEqual(plan.skipped, ["xx-test-1e"]);
	assert.strictEqual(plan.prefix, 22);
});

test("1 -> 3: a /21 region has room for exactly one more", () => {
	const existing = legacyLayout(["xx-test-1a"]);
	const plan = planSubnetLayout({ azs: zones("xx-test-1", 3), existing });

	assert.deepStrictEqual(plan.cidrs, { "xx-test-1a": "172.21.16.0/21", "xx-test-1b": "172.21.24.0/21" });
	assert.deepStrictEqual(plan.skipped, ["xx-test-1c"]);
});

test("a fresh region with more than 16 AZs skips the rest", () => {
	const azs = zones("xx-test-1", 18);
	const plan = planSubnetLayout({ azs, existing: [] });

	assert.strictEqual(Object.keys(plan.cidrs).length, 16);
	assert.deepStrictEqual(plan.skipped, azs.slice(16));
	assertNoOverlaps(plan.cidrs);
	assertInsideVpc(plan.cidrs);
});

// --- Occupied space ----------------------------------------------------------------------

test("a subnet that isn't NPK's is avoided and doesn't set the size", () => {
	const existing = [
		...legacyLayout(zones("xx-test-1", 2)),
		{ az: null, cidr: "172.21.24.0/24" }
	];

	const plan = planSubnetLayout({ azs: zones("xx-test-1", 3), existing });

	assert.strictEqual(plan.cidrs["xx-test-1c"], "172.21.28.0/22");
	assert.strictEqual(plan.prefix, 22);
});

test("a dropped AZ's subnet still blocks its space", () => {
	// xx-test-1b is leaving. Terraform destroys its subnet in the same apply that creates the
	// new one, in no guaranteed order, so the new AZ must not reuse its block yet.
	const existing = legacyLayout(zones("xx-test-1", 3));
	const plan = planSubnetLayout({ azs: ["xx-test-1a", "xx-test-1c", "xx-test-1d"], existing });

	assert.strictEqual(plan.cidrs["xx-test-1d"], "172.21.28.0/22");
	assert.strictEqual(plan.cidrs["xx-test-1b"], undefined);
});

test("space freed by a subnet that is already gone is reused", () => {
	const existing = legacyLayout(zones("xx-test-1", 3)).filter(s => s.az != "xx-test-1b");
	const plan = planSubnetLayout({ azs: ["xx-test-1a", "xx-test-1c", "xx-test-1d"], existing });

	assert.strictEqual(plan.cidrs["xx-test-1d"], "172.21.20.0/22");
});

test("mixed sizes after a half-finished replacement: nothing resized, new AZ takes the smallest", () => {
	const existing = [
		{ az: "xx-test-1a", cidr: "172.21.16.0/23" },
		{ az: "xx-test-1b", cidr: "172.21.20.0/22" },
		{ az: "xx-test-1c", cidr: "172.21.24.0/22" }
	];

	const plan = planSubnetLayout({ azs: zones("xx-test-1", 4), existing });

	assertKept(plan, existing);
	assert.strictEqual(plan.cidrs["xx-test-1d"], "172.21.18.0/23");
	assertNoOverlaps(plan.cidrs);
});

test("two subnets claiming one AZ is an error, not a guess", () => {
	assert.throws(() => planSubnetLayout({
		azs: ["xx-test-1a"],
		existing: [{ az: "xx-test-1a", cidr: "172.21.16.0/22" }, { az: "xx-test-1a", cidr: "172.21.20.0/22" }]
	}), /More than one subnet claims xx-test-1a/);
});

// --- AWS response shaping ----------------------------------------------------------------

test("selectNpkVpc", () => {
	const tag = (name) => [{ Key: "Name", Value: name }];
	const npk = { VpcId: "vpc-1", CidrBlock: NPK_VPC_CIDR, Tags: tag("npk-eu-west-2") };

	assert.strictEqual(layout.selectNpkVpc("eu-west-2", []), null);
	assert.strictEqual(layout.selectNpkVpc("eu-west-2", [{ VpcId: "vpc-9", CidrBlock: NPK_VPC_CIDR, Tags: tag("other") }]), null);
	assert.strictEqual(layout.selectNpkVpc("eu-west-2", [npk]), npk);
	assert.throws(() => layout.selectNpkVpc("eu-west-2", [npk, { ...npk, VpcId: "vpc-2" }]), /vpc-1, vpc-2/);
	assert.throws(() => layout.selectNpkVpc("eu-west-2", [{ ...npk, CidrBlock: "10.0.0.0/16" }]), /10\.0\.0\.0\/16/);
});

test("existingSubnets keys NPK's subnets by AZ and keeps the rest as occupied", () => {
	const subnets = [
		{ CidrBlock: "172.21.16.0/23", AvailabilityZone: "eu-west-2a", Tags: [{ Key: "Name", Value: "npk-eu-west-2-subnet-eu-west-2a" }] },
		{ CidrBlock: "172.21.18.0/23", AvailabilityZone: "eu-west-2b", Tags: [{ Key: "Name", Value: "something-else" }] },
		{ CidrBlock: "172.21.20.0/23", AvailabilityZone: "eu-west-2c" },
		{ CidrBlock: "172.21.22.0/23", AvailabilityZone: "eu-west-2d", Tags: [{ Key: "Name", Value: "npk-eu-west-2-subnet-eu-west-2a" }] },
		{ AvailabilityZone: "eu-west-2a", Ipv6CidrBlockAssociationSet: [] }
	];

	assert.deepStrictEqual(layout.existingSubnets("eu-west-2", subnets), [
		{ cidr: "172.21.16.0/23", az: "eu-west-2a" },
		{ cidr: "172.21.18.0/23", az: null },
		{ cidr: "172.21.20.0/23", az: null },
		{ cidr: "172.21.22.0/23", az: null }
	]);
});

// --- Runner ------------------------------------------------------------------------------

let failed = 0;

tests.forEach(([name, fn]) => {
	try {
		fn();
		console.log(`ok - ${name}`);
	} catch (e) {
		failed++;
		console.log(`not ok - ${name}\n    ${e.message.split("\n").join("\n    ")}`);
	}
});

console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exitCode = (failed > 0) ? 1 : 0;
