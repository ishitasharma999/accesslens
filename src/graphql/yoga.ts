import { createYoga } from "graphql-yoga";
import type { Db } from "../db/client.js";
import { buildContext, type LlmConfig } from "./context.js";
import { GRAPHIQL_DEFAULT_QUERY } from "./default-query.js";
import { schema } from "./schema.js";

export function createGraphqlHandler(db: Db, jwtSecret: string, llm: LlmConfig | null) {
  return createYoga({
    schema,
    graphqlEndpoint: "/graphql",
    // The GraphiQL playground is served on GET /graphql in every environment
    // (intentionally, so the deployed demo can be explored).
    // It opens with a short guide and example queries instead of an empty editor.
    graphiql: { title: "AccessLens GraphQL", defaultQuery: GRAPHIQL_DEFAULT_QUERY },
    // Unexpected errors (bugs, database errors) are replaced by
    // "Unexpected error." so internals never leak; GraphQLErrors we throw
    // on purpose (UNAUTHENTICATED, FORBIDDEN, BAD_USER_INPUT) pass through.
    maskedErrors: true,
    context: ({ request }) => buildContext(request, db, jwtSecret, llm),
  });
}
