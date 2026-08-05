// The Lambda entry point.
//
// The logic lives in handler.mjs; this file exists so the deployed function's Handler setting stays
// `index.handler` — which is what the live function has always been configured with, and what the
// recovered baseline in infra/update-feed/ used.
//
// That matters for one specific reason. Swapping the code and the Handler setting are two separate
// API calls, and between them the function is broken: new code under the old Handler name cannot be
// found, and CloudFormation offers no way to make the pair atomic. Every deployed app polls this
// endpoint on launch, so even a few seconds of 502 is avoidable damage. Keeping the entry point
// fixed means a code update is a single call with no window at all.
export { handler } from "./handler.mjs";
