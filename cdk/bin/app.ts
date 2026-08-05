// The two isolation boundaries, and the only file in the CDK app that knows a product name.
//
// Both configurations are exported so the assertion suite can synth exactly what a deploy would,
// rather than a copy of it that drifts.
import { App } from "aws-cdk-lib";
import { UpdateFeedStack, type UpdateFeedStackProps } from "../update-feed-stack.ts";

// The live feed, recovered and documented in infra/update-feed/README.md. Every physical name here
// is the name the resource already has in the account: `cdk import` matches on physical id, so a
// CDK-generated name would make the running feed unadoptable and force a recreate underneath the
// installed fleet.
export const WORKSPACE_FEED: UpdateFeedStackProps = {
  bucketName: "app-updates",
  functionName: "app-updates",
  roleName: "app-updates-fn",
  apiName: "rf-tools-updates",
  products: ["desktop-app", "cli-tool-macos", "cli-tool-windows", "companion-app"],
  importExisting: true,
};

// Internal App. Separate stack rather than a fourth product on the workspace feed, because
// constraint 2 is "separate in its entirety": with one Lambda, the teammate's isolation would rest
// on a token-scoping branch in handler.mjs being right. Here it rests on the workspace role having
// no statement that names this bucket.
//
// ⚠ The bucket already exists and is PUBLIC (PublicReadUpdates, verified 2026-07-26). It is marked
// `externalBucket` rather than adopted, because adopting it would apply this template's
// BlockPublicAccess.BLOCK_ALL and `BlockPublicPolicy: true` neutralises PublicReadUpdates on the
// spot — stranding every installed copy, which polls that bucket, before the transitional build
// that moves them onto this feed has even shipped. So the Lambda, role and API are new and managed;
// the bucket is referenced by name and untouched.
//
// Clearing `externalBucket` is the cutover. It is a separate, owner-triggered change, and the owner
// asked (2026-07-26) that the public bucket keep serving until they say otherwise.
export const AWSCONTROL_FEED: UpdateFeedStackProps = {
  bucketName: "internal-updates",
  functionName: "awsctl-feed",
  roleName: "awsctl-feed-fn",
  apiName: "awsctl-updates",
  products: ["internal"],
  externalBucket: true,
};

const app = new App();
new UpdateFeedStack(app, "WorkspaceUpdateFeed", WORKSPACE_FEED);
new UpdateFeedStack(app, "AwsControlUpdateFeed", AWSCONTROL_FEED);
