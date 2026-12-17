import { readFileSync } from "node:fs";
import { z } from "zod";
import { PERMISSION_LEVELS } from "./permissions.js";

const rolePolicySchema = z.object({
  maxRepoPermission: z.enum(PERMISSION_LEVELS),
  allowedTeams: z.array(z.string().min(1)),
  orgAdminAllowed: z.boolean(),
});

const policyFileSchema = z.object({
  // At least one role, keys like "engineer".
  roles: z.record(z.string().min(1), rolePolicySchema).refine((roles) => Object.keys(roles).length > 0, {
    message: "at least one role is required",
  }),
});

export type RolePolicy = z.infer<typeof rolePolicySchema>;
export type RolesPolicy = Record<string, RolePolicy>;

// Validate a parsed JSON value. Throws a ZodError listing every problem.
export function parseRolesPolicy(json: unknown): RolesPolicy {
  return policyFileSchema.parse(json).roles;
}

export function loadRolesPolicy(path = "policy/roles.json"): RolesPolicy {
  const json: unknown = JSON.parse(readFileSync(path, "utf8"));
  return parseRolesPolicy(json);
}
