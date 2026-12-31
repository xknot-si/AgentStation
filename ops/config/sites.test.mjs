import assert from "node:assert/strict";
import test from "node:test";
import { deployRootOf, validSiteName } from "./sites.mjs";

test("the deploy root is the parent of releases/", () => {
  assert.equal(deployRootOf("/srv/knot/releases/knot-2.0.0-abc1234"), "/srv/knot");
  assert.equal(deployRootOf("/srv/knot"), "/srv/knot");
  assert.equal(deployRootOf("/srv/releases-notes/knot"), "/srv/releases-notes/knot");
});

test("site names stay filesystem-safe", () => {
  assert.ok(validSiteName("local"));
  assert.ok(validSiteName("knot.example.com"));
  assert.ok(!validSiteName("../etc"));
  assert.ok(!validSiteName("site name"));
  assert.ok(!validSiteName(""));
});
