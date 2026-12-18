// What GraphiQL shows the first time someone opens /graphql.
// It is a guide as much as a query: every line starting with # is a comment.
export const GRAPHIQL_DEFAULT_QUERY = /* GraphQL */ `# Welcome to the AccessLens API.
#
# New here? The home page (/) explains the project and has a one-click demo.
#
# 1. Get a token. Either click "Start demo" on the home page and copy the
#    token it shows, or log in with your own account:
#
#      mutation { login(email: "you@example.com", password: "...") { token } }
#
# 2. Open "Headers" at the bottom and add:
#      { "Authorization": "Bearer <your token>" }
#
# 3. Press the pink Run button. Try the queries below one at a time:
#    select one, or put your cursor inside it.

# Who am I?
query Me {
  me { name role }
}

# Access problems found by comparing GitHub with the HR roster and role policy.
query OpenFindings {
  findings(status: OPEN) {
    id rule login resource severity status firstSeenAt details
  }
}

# Each scheduled sync + drift check, with counts.
query RecentRuns {
  driftRuns(limit: 5) { runKey status startedAt finishedAt summary }
}

# Ask Claude to explain a finding in plain language. Names, emails and logins
# are replaced by pseudonyms before anything leaves the server.
mutation Explain {
  explainFindingRisk(findingId: "1") { explanation toolCalls model }
}
`;
