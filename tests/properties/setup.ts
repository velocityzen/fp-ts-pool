import * as hegel from "@hegeldev/hegel";

// Hegel picks its settings profile from the environment: `development`
// locally (100 cases, random seed, failures saved in .hegel/) and `ci` on a CI
// server (100 cases, derandomized, no example database).
//
// PROPERTY_TESTS=nightly asks for a deeper, randomized search, of 2,000 cases
// per property or PROPERTY_TEST_CASES. Hegel's own HEGEL_DEFAULT_PROFILE
// can't name a profile registered here, because registering one already
// resolves that variable.
if (process.env.PROPERTY_TESTS === "nightly") {
  const cases = Number(process.env.PROPERTY_TEST_CASES ?? 2000);
  if (!Number.isInteger(cases) || cases < 1) {
    throw new Error(
      `PROPERTY_TEST_CASES must be a whole number, at least 1, not ${String(process.env.PROPERTY_TEST_CASES)}`,
    );
  }
  hegel.registerProfile("nightly", { testCases: cases, derandomize: false });
  hegel.setDefaultProfile("nightly");
}
