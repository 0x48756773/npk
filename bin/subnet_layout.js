'use strict';

// Per-region subnet layout for NPK's VPCs.
//
// A subnet's CIDR can't change in place. Terraform replaces the subnet, and the replacement
// either collides with a subnet that hasn't been destroyed yet (InvalidSubnet.Conflict) or
// can't happen at all because instances are running in the old one. So the layout is read
// back from what is already deployed and extended, never recomputed:
//
//   - An AZ that already has an NPK subnet keeps that exact CIDR.
//   - A new AZ gets the lowest free block inside the VPC that is the same size as the region's
//     existing NPK subnets and overlaps no subnet in the VPC, NPK's or not.
//   - A region with no NPK subnets yet uses /24s (FRESH_SUBNET_NEWBITS), which doesn't depend
//     on how many AZs the region has. With nothing occupied, the lowest free block for the
//     AZ at position i is block i.
//   - A new AZ that doesn't fit is skipped, not fatal. The caller drops it from the region.
//
// Before this, every subnet was cidrsubnet(vpc, log2map[azCount], position). When a region's
// AZ count crossed 1→2, 3→4 or 7→8, every subnet in it changed size. eu-west-2 did exactly
// that when it gained eu-west-2d in 2026-11.
//
// Everything in this file is pure, so it can be tested without AWS (subnet_layout.test.js).
// bin/index.js does the lookups.

// The CIDR of every NPK VPC. terraform.jsonnet reads it from validatedSettings.vpcCidr, so this
// is the only place it is written down.
const NPK_VPC_CIDR = "172.21.16.0/20";

// /24s inside the /20: room for 16 AZs, each with ~250 usable addresses.
const FRESH_SUBNET_NEWBITS = 4;

function parseCidr(cidr) {
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr ?? "");

	if (!match) {
		throw new Error(`Not an IPv4 CIDR: ${cidr}`);
	}

	const octets = match.slice(1, 5).map(Number);
	const prefix = Number(match[5]);

	if (octets.some(o => o > 255) || prefix > 32) {
		throw new Error(`Not an IPv4 CIDR: ${cidr}`);
	}

	// Plain arithmetic rather than bitwise operators, which are signed 32-bit in JavaScript.
	const base = octets.reduce((acc, o) => acc * 256 + o, 0);
	const size = 2 ** (32 - prefix);

	if (base % size != 0) {
		throw new Error(`CIDR has host bits set: ${cidr}`);
	}

	return { base, prefix, size };
}

function formatCidr({ base, prefix }) {
	return [24, 16, 8, 0].map(shift => Math.floor(base / 2 ** shift) % 256).join(".") + "/" + prefix;
}

function overlaps(a, b) {
	return a.base < b.base + b.size && b.base < a.base + a.size;
}

// Terraform's cidrsubnet(prefix, newbits, netnum).
function cidrsubnet(cidr, newbits, netnum) {
	const parent = parseCidr(cidr);
	const prefix = parent.prefix + newbits;

	if (prefix > 32 || netnum < 0 || netnum >= 2 ** newbits) {
		throw new Error(`cidrsubnet(${cidr}, ${newbits}, ${netnum}) is out of range`);
	}

	return formatCidr({ base: parent.base + netnum * 2 ** (32 - prefix), prefix });
}

function vpcName(region) {
	return `npk-${region}`;
}

function subnetName(region, az) {
	return `npk-${region}-subnet-${az}`;
}

function nameTag(resource) {
	return (resource.Tags ?? []).find(t => t.Key == "Name")?.Value;
}

// Picks the NPK VPC out of a DescribeVpcs result. Returns null when the region has none yet.
//
// Throws rather than guess when the answer is ambiguous. Treating a deployed region as fresh
// would renumber every subnet in it, which is the failure this file exists to prevent.
function selectNpkVpc(region, vpcs, vpcCidr = NPK_VPC_CIDR) {
	const matches = (vpcs ?? []).filter(v => nameTag(v) == vpcName(region));

	if (matches.length == 0) {
		return null;
	}

	if (matches.length > 1) {
		throw new Error(`${matches.length} VPCs in ${region} are tagged ${vpcName(region)} `
			+ `(${matches.map(v => v.VpcId).join(", ")}), so there is no telling which one `
			+ `Terraform manages.`);
	}

	if (matches[0].CidrBlock != vpcCidr) {
		throw new Error(`VPC ${matches[0].VpcId} (${vpcName(region)}) is ${matches[0].CidrBlock}, `
			+ `but NPK's VPCs are ${vpcCidr}.`);
	}

	return matches[0];
}

// Turns a DescribeSubnets result for the NPK VPC into planSubnetLayout()'s `existing` input.
// A subnet counts as NPK's for an AZ only if its Name tag is the one vpc.libsonnet gives it,
// which is also its Terraform resource name. Anything else in the VPC is kept as occupied
// space with az: null.
function existingSubnets(region, subnets) {
	return (subnets ?? [])
		.filter(s => !!s.CidrBlock)
		.map(s => ({
			cidr: s.CidrBlock,
			az: (nameTag(s) == subnetName(region, s.AvailabilityZone)) ? s.AvailabilityZone : null
		}));
}

// azs:      the AZs this deploy wants subnets in, in order.
// existing: every subnet currently in the region's NPK VPC as { cidr, az }, where az is null
//           for a subnet that isn't one of NPK's. Empty when the VPC doesn't exist yet.
//
// All of `existing` is treated as occupied. That includes the subnet of an AZ that has dropped
// out of `azs`: Terraform will destroy it in the same apply that creates the new subnets, in no
// guaranteed order, so its block can't be handed out until a later deploy.
//
// Returns:
//   cidrs:   { [az]: cidr } for every AZ in `azs` that has a subnet
//   added:   AZs that had no subnet and were given one
//   skipped: AZs that had no subnet and couldn't be given one
//   prefix:  the subnet size used for new AZs
function planSubnetLayout({ vpcCidr = NPK_VPC_CIDR, azs, existing = [] }) {
	const vpc = parseCidr(vpcCidr);
	const occupied = existing.map(s => parseCidr(s.cidr));

	const kept = {};
	existing.filter(s => s.az !== null).forEach((s) => {
		if (kept[s.az] !== undefined) {
			throw new Error(`More than one subnet claims ${s.az} (${kept[s.az]} and ${s.cidr}).`);
		}

		kept[s.az] = s.cidr;
	});

	// New AZs match the region's existing NPK subnets. Those should all be one size. If they
	// aren't, for example after an apply that died partway through replacing them, use the
	// smallest: it is the likeliest to fit, and nothing that exists is resized either way.
	const npkPrefixes = existing.filter(s => s.az !== null).map(s => parseCidr(s.cidr).prefix);
	const prefix = (npkPrefixes.length > 0)
		? Math.max(...npkPrefixes)
		: vpc.prefix + FRESH_SUBNET_NEWBITS;

	const size = 2 ** (32 - prefix);

	const cidrs = {};
	const added = [];
	const skipped = [];

	azs.forEach((az) => {
		if (kept[az] !== undefined) {
			cidrs[az] = kept[az];
			return;
		}

		let block = null;

		if (prefix >= vpc.prefix) {
			for (let base = vpc.base; base + size <= vpc.base + vpc.size; base += size) {
				const candidate = { base, prefix, size };

				if (!occupied.some(o => overlaps(o, candidate))) {
					block = candidate;
					break;
				}
			}
		}

		if (block === null) {
			skipped.push(az);
			return;
		}

		occupied.push(block);
		cidrs[az] = formatCidr(block);
		added.push(az);
	});

	return { cidrs, added, skipped, prefix };
}

module.exports = {
	NPK_VPC_CIDR,
	FRESH_SUBNET_NEWBITS,
	parseCidr,
	formatCidr,
	overlaps,
	cidrsubnet,
	vpcName,
	subnetName,
	selectNpkVpc,
	existingSubnets,
	planSubnetLayout
};
