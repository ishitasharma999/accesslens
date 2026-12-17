import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "../src/db/client.js";
import { githubMembers, reviewItems } from "../src/db/schema.js";
import { decideItem } from "../src/reviews/service.js";
import { testApp } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { gql } from "./helpers/graphql.js";
import { seedDriftScenario } from "./helpers/seed.js";
import { userWithToken } from "./helpers/users.js";

const app = testApp();

const CREATE = /* GraphQL */ `
  mutation ($input: CreateCampaignInput!) {
    createCampaign(input: $input) {
      id
      name
      status
      progress { total decided approved revoked }
    }
  }
`;
const DECIDE = /* GraphQL */ `
  mutation ($itemId: ID!, $decision: ReviewDecision!, $justification: String!) {
    decideReviewItem(itemId: $itemId, decision: $decision, justification: $justification) {
      id
      decision
      justification
      decidedAt
    }
  }
`;
const MY_ITEMS = /* GraphQL */ `
  query ($pendingOnly: Boolean) {
    myReviewItems(pendingOnly: $pendingOnly) { id login resource access employeeStatus decision }
  }
`;

let admin: Awaited<ReturnType<typeof userWithToken>>;
let rev1: Awaited<ReturnType<typeof userWithToken>>;
let rev2: Awaited<ReturnType<typeof userWithToken>>;
let auditor: Awaited<ReturnType<typeof userWithToken>>;

beforeEach(async () => {
  await resetDb();
  // 4 members (ann, bob, carl, ghost), ann in team engineering and admin on repo api.
  await seedDriftScenario();
  admin = await userWithToken("admin");
  rev1 = await userWithToken("reviewer", "rev1@example.com");
  rev2 = await userWithToken("reviewer", "rev2@example.com");
  auditor = await userWithToken("auditor");
});
afterAll(async () => {
  await pool.end();
});

async function newCampaign(reviewers = [rev1, rev2]) {
  const res = await gql(app, CREATE, { input: { name: "Q4 2026 review", reviewerIds: reviewers.map((r) => String(r.user.id)) } }, admin.token);
  return res;
}

describe("createCampaign", () => {
  it("snapshots every current grant and assigns each login to one reviewer", async () => {
    const res = await newCampaign();
    expect(res.errors).toBeUndefined();
    // 4 org memberships + 1 team membership + 1 repo permission
    expect(res.data.createCampaign).toMatchObject({ status: "OPEN", progress: { total: 6, decided: 0 } });

    const items = await db.select().from(reviewItems);
    // All of ann's grants (org, team, repo) went to the same reviewer.
    const annReviewers = new Set(items.filter((i) => i.login === "ann").map((i) => i.reviewerId));
    expect(annReviewers.size).toBe(1);
    // Both reviewers got work.
    expect(new Set(items.map((i) => i.reviewerId)).size).toBe(2);
    // HR data was copied in: bob is terminated.
    expect(items.find((i) => i.login === "bob")).toMatchObject({ employeeStatus: "terminated", employeeRole: "engineer" });
    expect(items.find((i) => i.login === "ghost")).toMatchObject({ employeeEmail: null });
  });

  it("is a frozen snapshot: later syncs do not change the items", async () => {
    await newCampaign();
    await db.delete(githubMembers);
    expect(await db.select().from(reviewItems)).toHaveLength(6);
  });

  it("only admins can create campaigns, and reviewers must be reviewer or admin users", async () => {
    const asReviewer = await gql(app, CREATE, { input: { name: "x", reviewerIds: [String(rev1.user.id)] } }, rev1.token);
    expect(asReviewer.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");

    const auditorAsReviewer = await gql(app, CREATE, { input: { name: "x", reviewerIds: [String(auditor.user.id)] } }, admin.token);
    expect(auditorAsReviewer.errors?.[0]?.extensions?.code).toBe("BAD_USER_INPUT");
  });
});

describe("decideReviewItem", () => {
  it("the assigned reviewer can approve with a justification", async () => {
    await newCampaign([rev1]);
    const items = (await gql(app, MY_ITEMS, {}, rev1.token)).data.myReviewItems;
    const res = await gql(app, DECIDE, { itemId: items[0].id, decision: "APPROVE", justification: "Needed for on-call duties" }, rev1.token);

    expect(res.errors).toBeUndefined();
    expect(res.data.decideReviewItem).toMatchObject({ decision: "APPROVE", justification: "Needed for on-call duties" });
    expect(res.data.decideReviewItem.decidedAt).toEqual(expect.any(String));
  });

  it("nobody else can decide, not even an admin", async () => {
    await newCampaign([rev1]);
    const [item] = await db.select().from(reviewItems);

    for (const other of [rev2, admin]) {
      const res = await gql(app, DECIDE, { itemId: String(item!.id), decision: "REVOKE", justification: "I think this should go" }, other.token);
      expect(res.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
    }
    const auditorTry = await gql(app, DECIDE, { itemId: String(item!.id), decision: "REVOKE", justification: "I think this should go" }, auditor.token);
    expect(auditorTry.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
  });

  it("requires a real justification", async () => {
    await newCampaign([rev1]);
    const [item] = await db.select().from(reviewItems);
    const res = await gql(app, DECIDE, { itemId: String(item!.id), decision: "APPROVE", justification: "   ok   " }, rev1.token);
    expect(res.errors?.[0]?.extensions?.code).toBe("BAD_USER_INPUT");
  });

  it("a decision is final", async () => {
    await newCampaign([rev1]);
    const [item] = await db.select().from(reviewItems);
    await gql(app, DECIDE, { itemId: String(item!.id), decision: "APPROVE", justification: "Needed for the job" }, rev1.token);
    const again = await gql(app, DECIDE, { itemId: String(item!.id), decision: "REVOKE", justification: "Changed my mind" }, rev1.token);
    expect(again.errors?.[0]?.extensions?.code).toBe("CONFLICT");
  });

  it("two simultaneous decisions on one item: exactly one wins", async () => {
    await newCampaign([rev1]);
    const [item] = await db.select().from(reviewItems);
    const results = await Promise.allSettled([
      decideItem(db, { itemId: item!.id, userId: rev1.user.id, decision: "approve", justification: "first decision here" }),
      decideItem(db, { itemId: item!.id, userId: rev1.user.id, decision: "revoke", justification: "second decision here" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("the database refuses a decision without justification even if code is bypassed", async () => {
    await newCampaign([rev1]);
    const [item] = await db.select().from(reviewItems);
    await expect(
      db.update(reviewItems).set({ decision: "approve", justification: "  ", decidedAt: new Date() }).where(eq(reviewItems.id, item!.id)),
    ).rejects.toThrow();
  });

  it("unknown item gives NOT_FOUND", async () => {
    const res = await gql(app, DECIDE, { itemId: "99999", decision: "APPROVE", justification: "long enough text" }, rev1.token);
    expect(res.errors?.[0]?.extensions?.code).toBe("NOT_FOUND");
  });
});

describe("visibility and closing", () => {
  it("reviewers see only their own items; auditors and admins see all", async () => {
    const { data } = await newCampaign();
    const id = data.createCampaign.id;
    const query = `query ($id: ID!) { campaign(id: $id) { items { id reviewerId } } }`;

    const r1 = (await gql(app, query, { id }, rev1.token)).data.campaign.items;
    const r2 = (await gql(app, query, { id }, rev2.token)).data.campaign.items;
    const all = (await gql(app, query, { id }, auditor.token)).data.campaign.items;

    expect(r1.every((i: { reviewerId: string }) => i.reviewerId === String(rev1.user.id))).toBe(true);
    expect(r1.length + r2.length).toBe(6);
    expect(all).toHaveLength(6);
  });

  it("cannot close with undecided items; closes when all are decided; no decisions after closing", async () => {
    const { data } = await newCampaign([rev1]);
    const id = data.createCampaign.id;
    const CLOSE = `mutation ($id: ID!) { closeCampaign(id: $id) { status closedAt progress { decided approved revoked } } }`;

    const early = await gql(app, CLOSE, { id }, admin.token);
    expect(early.errors?.[0]?.extensions?.code).toBe("CONFLICT");
    expect(early.errors?.[0]?.message).toContain("6 item(s)");

    const items = (await gql(app, MY_ITEMS, {}, rev1.token)).data.myReviewItems;
    for (const item of items) {
      const decision = item.employeeStatus === "terminated" || item.employeeStatus === null ? "REVOKE" : "APPROVE";
      await gql(app, DECIDE, { itemId: item.id, decision, justification: "Reviewed against HR roster" }, rev1.token);
    }

    const closed = await gql(app, CLOSE, { id }, admin.token);
    expect(closed.data.closeCampaign).toMatchObject({ status: "CLOSED", progress: { decided: 6, approved: 4, revoked: 2 } });

    // Reassigning or deciding after close is refused.
    const [item] = await db.select().from(reviewItems);
    await db.update(reviewItems).set({ decision: null, justification: null, decidedAt: null }).where(eq(reviewItems.id, item!.id));
    const late = await gql(app, DECIDE, { itemId: String(item!.id), decision: "APPROVE", justification: "too late for this" }, rev1.token);
    expect(late.errors?.[0]?.extensions?.code).toBe("CONFLICT");
  });

  it("an admin can reassign an undecided item, and then only the new reviewer can decide", async () => {
    await newCampaign([rev1]);
    const [item] = await db.select().from(reviewItems);
    const REASSIGN = `mutation ($itemId: ID!, $reviewerId: ID!) { reassignReviewItem(itemId: $itemId, reviewerId: $reviewerId) { reviewerId } }`;

    const res = await gql(app, REASSIGN, { itemId: String(item!.id), reviewerId: String(rev2.user.id) }, admin.token);
    expect(res.data.reassignReviewItem.reviewerId).toBe(String(rev2.user.id));

    const old = await gql(app, DECIDE, { itemId: String(item!.id), decision: "APPROVE", justification: "still mine right?" }, rev1.token);
    expect(old.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
    const now = await gql(app, DECIDE, { itemId: String(item!.id), decision: "APPROVE", justification: "now it is mine" }, rev2.token);
    expect(now.errors).toBeUndefined();
  });
});

describe("review audit trail", () => {
  it("campaign creation, each decision and closing are in the audit log, and the chain is valid", async () => {
    const { auditLog } = await import("../src/db/schema.js");
    const { verifyAuditChain } = await import("../src/audit/log.js");
    const { data } = await newCampaign([rev1]);
    const items = (await gql(app, MY_ITEMS, {}, rev1.token)).data.myReviewItems;
    for (const item of items) {
      await gql(app, DECIDE, { itemId: item.id, decision: "APPROVE", justification: "Reviewed and still needed" }, rev1.token);
    }
    await gql(app, `mutation ($id: ID!) { closeCampaign(id: $id) { status } }`, { id: data.createCampaign.id }, admin.token);

    const entries = await db.select().from(auditLog);
    const actions = entries.map((e) => e.action).filter((a) => a.startsWith("campaign.") || a.startsWith("review."));
    expect(actions).toEqual(["campaign.created", ...items.map(() => "review.decided"), "campaign.closed"]);
    const decided = entries.find((e) => e.action === "review.decided");
    expect(decided).toMatchObject({ actor: `user:${rev1.user.id}` });
    expect(decided?.data).toMatchObject({ decision: "approve", justification: "Reviewed and still needed" });
    expect(await verifyAuditChain(db)).toMatchObject({ valid: true });
  });
});
