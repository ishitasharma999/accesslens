import type { Express } from "express";
import request from "supertest";

// POST a GraphQL operation and return the parsed body.
export async function gql(
  app: Express,
  query: string,
  variables: Record<string, unknown> = {},
  token?: string,
): Promise<{ data?: any; errors?: { message: string; extensions?: { code?: string } }[] }> {
  const req = request(app).post("/graphql").set("content-type", "application/json");
  if (token) req.set("authorization", `Bearer ${token}`);
  const res = await req.send({ query, variables });
  return res.body;
}
