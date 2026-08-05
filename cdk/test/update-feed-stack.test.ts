// Assertions against the synthesised CloudFormation, not against the CDK source.
//
// A construct's intent and the template it emits drift apart silently: a prop rename, a CDK minor
// bump or a helpful-looking `grant*()` call all change the template without changing anything that
// looks wrong in the source. The two properties that actually matter here — nothing is publicly
// readable, and the feed cannot reach past its own product prefixes — are properties of the
// template, so that is what these read.
//
// The props come from bin/app.ts rather than being restated here, so what is asserted is what a
// deploy would actually create.
import test from "node:test";
import assert from "node:assert";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { UpdateFeedStack, type UpdateFeedStackProps } from "../update-feed-stack.ts";
import { WORKSPACE_FEED, AWSCONTROL_FEED } from "../bin/app.ts";

const synth = (props: UpdateFeedStackProps, id = "TestFeed") =>
  Template.fromStack(new UpdateFeedStack(new App(), id, props));

/** Every string anywhere inside a rendered template value, Fn::Join arms included. */
function leafStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) leafStrings(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) leafStrings(v, out);
  return out;
}

/** Every IAM statement in the template, wherever it is attached. */
function allStatements(template: Template): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const resource of Object.values(template.toJSON().Resources ?? {}) as Record<string, any>[]) {
    for (const s of resource.Properties?.PolicyDocument?.Statement ?? []) out.push(s);
    for (const policy of resource.Properties?.Policies ?? []) {
      for (const s of policy?.PolicyDocument?.Statement ?? []) out.push(s);
    }
  }
  return out;
}

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v == null ? [] : [String(v)]);

test("the bucket blocks public access on all four axes, versions objects and encrypts at rest", () => {
  // Internal App's bucket carries a PublicReadUpdates policy today and every build back to 0.7.0 is
  // world-readable to anyone who knows the URL. All four blocks, not three: BlockPublicPolicy alone
  // still lets an already-attached policy stand, and IgnorePublicAcls alone still lets one be added.
  // Only stacks that OWN their bucket. Internal App's is referenced, not declared, precisely so this
  // template cannot impose these settings on it while installed copies still poll it publicly —
  // see the "does not declare its bucket at all" test. Its lockdown is the cutover, not a deploy.
  for (const props of [WORKSPACE_FEED, AWSCONTROL_FEED].filter((p) => !p.externalBucket)) {
    synth(props).hasResourceProperties("AWS::S3::Bucket", {
      BucketName: props.bucketName,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      VersioningConfiguration: { Status: "Enabled" },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }],
      },
    });
  }
});

test("the feed role can read this stack's product prefixes and nothing else", () => {
  for (const props of [WORKSPACE_FEED, AWSCONTROL_FEED]) {
    const reads = allStatements(synth(props)).filter((s) => asList(s.Action).includes("s3:GetObject"));
    assert.strictEqual(reads.length, 1, "one statement grants object reads, so there is one to audit");

    const arns = leafStrings(reads[0].Resource);
    // Two renderings, same grant. An owned bucket contributes its arn as a GetAtt, so the prefix is
    // a trailing literal `/product/*`; a referenced one is a plain string, so the whole arn is one
    // literal ending in the same thing. Matching on the suffix covers both without asserting which.
    assert.deepStrictEqual(
      arns.filter((s) => /\/[^/]+\/\*$/.test(s)).map((s) => s.slice(s.lastIndexOf("/", s.length - 3))).sort(),
      props.products.map((p) => `/${p}/*`).sort(),
    );
    // A bucket-wide grant would make the prefix list decorative.
    for (const arn of arns) assert.ok(arn !== "*" && arn !== "/*", `over-broad read grant: ${arn}`);
  }
});

test("no statement anywhere grants s3:* or Resource *", () => {
  for (const props of [WORKSPACE_FEED, AWSCONTROL_FEED]) {
    const template = synth(props);
    for (const statement of allStatements(template)) {
      for (const action of asList(statement.Action)) {
        assert.notStrictEqual(action, "s3:*", `s3:* granted in ${props.bucketName}`);
        assert.notStrictEqual(action, "*", `full wildcard action in ${props.bucketName}`);
      }
      for (const resource of asList(statement.Resource)) {
        assert.notStrictEqual(resource, "*", `Resource "*" in ${props.bucketName}`);
      }
    }
    // Belt and braces: catches a wildcard smuggled in somewhere allStatements does not walk, such as
    // a managed policy arn or a bucket policy added by a convenience prop.
    const raw = JSON.stringify(template.toJSON());
    assert.ok(!raw.includes('"s3:*"'), "s3:* appears somewhere in the template");
    assert.ok(!raw.includes('"Resource":"*"'), 'Resource "*" appears somewhere in the template');
  }
});

test("the function runs on nodejs20.x", () => {
  // nodejs20.x is the last runtime that hands @aws-sdk/* to the function. handler.mjs imports them
  // expecting exactly that, and the deployed asset is three .mjs files with no node_modules.
  synth(WORKSPACE_FEED).hasResourceProperties("AWS::Lambda::Function", {
    Runtime: "nodejs20.x",
    Handler: "index.handler",
  });
});

test("NO Lambda Function URL is created", () => {
  // Function URLs are blocked in this account — a correct AllowPublicInvoke resource policy still
  // returns AccessDeniedException. This keeps the dead end closed, because a Function URL is the
  // obvious simplification for anyone who has not yet hit that wall.
  for (const props of [WORKSPACE_FEED, AWSCONTROL_FEED]) synth(props).resourceCountIs("AWS::Lambda::Url", 0);
});

test("the two stacks name different buckets and neither template mentions the other's", () => {
  const workspace = synth(WORKSPACE_FEED, "WorkspaceUpdateFeed");
  const internal = synth(AWSCONTROL_FEED, "AwsControlUpdateFeed");

  assert.notStrictEqual(WORKSPACE_FEED.bucketName, AWSCONTROL_FEED.bucketName);
  workspace.hasResourceProperties("AWS::S3::Bucket", { BucketName: WORKSPACE_FEED.bucketName });
  // Internal App's bucket is referenced rather than declared, so it appears only where the role is
  // scoped to it — which is still enough to prove the two stacks aim at different buckets.
  assert.ok(JSON.stringify(internal.toJSON()).includes(AWSCONTROL_FEED.bucketName));

  // Constraint 2: the identity issued to the shared-workspace teammate must have no reach into AWS
  // Control — not publish, not read, not enumerate. Two templates that never name each other is what
  // makes that an IAM property rather than a branch in handler.mjs being right.
  assert.ok(!JSON.stringify(workspace.toJSON()).includes("internal"));
  assert.ok(!JSON.stringify(internal.toJSON()).includes("desktop-app"));
});

test("the token map is a noEcho parameter, never a literal in the template", () => {
  const template = synth(WORKSPACE_FEED).toJSON();
  assert.strictEqual(template.Parameters?.AccessTokens?.NoEcho, true);

  const fn = Object.values(template.Resources as Record<string, any>)
    .find((r) => r.Type === "AWS::Lambda::Function");
  assert.deepStrictEqual(fn.Properties.Environment.Variables.ACCESS_TOKENS, { Ref: "AccessTokens" });
  assert.strictEqual(fn.Properties.Environment.Variables.PRODUCTS, WORKSPACE_FEED.products.join(","));
  assert.strictEqual(fn.Properties.Environment.Variables.URL_TTL_SECONDS, "900");
  assert.strictEqual(fn.Properties.Environment.Variables.URL_TTL_LARGE_SECONDS, "3600");
});

test("one $default route, so a new channel is a code change and not an infra change", () => {
  // The route table lives in routes.mjs. If API Gateway enumerated the routes instead, adding the
  // beta channel would need a deploy of the API as well as the function, and the two could disagree.
  const template = synth(WORKSPACE_FEED);
  template.resourceCountIs("AWS::ApiGatewayV2::Route", 1);
  template.hasResourceProperties("AWS::ApiGatewayV2::Route", { RouteKey: "$default" });
});

test("importExisting retains the live resources, so adopting them can never delete them", () => {
  // The workspace feed is what every deployed app polls on launch. Adopting it into CDK must not put
  // a rollback in a position to tear it down: a client with no feed has no channel left through
  // which to receive its own fix.
  assert.strictEqual(WORKSPACE_FEED.importExisting, true);
  const template = synth(WORKSPACE_FEED);
  for (const type of [
    "AWS::S3::Bucket", "AWS::IAM::Role", "AWS::Lambda::Function", "AWS::ApiGatewayV2::Api",
  ]) {
    template.hasResource(type, { DeletionPolicy: "Retain", UpdateReplacePolicy: "Retain" });
  }

  // Without the flag nothing is retained, so the flag does real work rather than restating a CDK
  // default. Checked on the Lambda: Internal App's bucket is not in its template to compare.
  const fresh = synth(AWSCONTROL_FEED).toJSON();
  const byType = (t: string) =>
    Object.values(fresh.Resources as Record<string, any>).filter((r) => r.Type === t);
  assert.strictEqual(byType("AWS::Lambda::Function")[0].DeletionPolicy, undefined);
});

test("the adopted resources carry the physical names the live feed already has", () => {
  // cdk import matches a template resource to a live one by physical id, and these are the names
  // recorded in infra/update-feed/README.md. A CDK-generated name makes the live feed unimportable.
  const template = synth(WORKSPACE_FEED, "WorkspaceUpdateFeed");
  template.hasResourceProperties("AWS::S3::Bucket", { BucketName: "app-updates" });
  template.hasResourceProperties("AWS::IAM::Role", { RoleName: "app-updates-fn" });
  template.hasResourceProperties("AWS::Lambda::Function", { FunctionName: "app-updates" });
  template.hasResourceProperties("AWS::ApiGatewayV2::Api", { Name: "rf-tools-updates" });
});

test("the Internal App stack does not declare its bucket at all", () => {
  // The bucket exists and is PUBLIC on purpose while installed copies still poll it. Declaring it
  // would apply BlockPublicAccess.BLOCK_ALL, and BlockPublicPolicy:true kills PublicReadUpdates
  // immediately — the whole fleet stranded by a deploy that reported success. Referencing it by
  // name means the template has no opinion about it and cannot change it.
  const t = Template.fromStack(new UpdateFeedStack(new App(), "B", AWSCONTROL_FEED));
  t.resourceCountIs("AWS::S3::Bucket", 0);
  t.resourceCountIs("AWS::S3::BucketPolicy", 0);
  const json = JSON.stringify(t.toJSON());
  assert.ok(!json.includes("PublicAccessBlockConfiguration"),
    "no public-access setting may appear in a template that does not own the bucket");
});

test("the workspace stack still owns its bucket", () => {
  // The guard above must not silently spread: Stack A's bucket is private and adopted, and losing
  // that would mean nothing enforces its public-access blocks.
  Template.fromStack(new UpdateFeedStack(new App(), "A", WORKSPACE_FEED))
    .resourceCountIs("AWS::S3::Bucket", 1);
});

test("the feed role still reaches the referenced bucket's prefix", () => {
  // fromBucketName must still produce a usable arnForObjects, or the Lambda gets a role that
  // grants nothing and every download 500s.
  const json = JSON.stringify(
    Template.fromStack(new UpdateFeedStack(new App(), "B2", AWSCONTROL_FEED)).toJSON());
  assert.ok(json.includes(":s3:::internal-updates/internal/*"),
    "the role must still be scoped to the referenced bucket's product prefix");
  assert.ok(json.includes("s3:GetObject"), "and must still be granted the read");
});

test("the feed can list its own prefixes, so a missing object is a 404 and not AccessDenied", () => {
  // Not an enumeration feature — the handler never lists. Without s3:ListBucket, S3 answers a
  // GetObject for a key that does not exist with AccessDenied instead of NoSuchKey, because it
  // withholds existence from a caller that cannot list. That collapses "nothing published on this
  // channel yet" and "this role's prefix list is missing the product" into one indistinguishable
  // error, and the feed reported the second as the first: a correctly published cli-tool-macos
  // artifact came back as an empty channel. handler.mjs splits them 404-vs-502; this grant is what
  // makes the split mean anything, so losing it silently re-breaks the diagnosis.
  for (const props of [WORKSPACE_FEED, AWSCONTROL_FEED]) {
    const lists = allStatements(synth(props)).filter((s) => asList(s.Action).includes("s3:ListBucket"));
    assert.strictEqual(lists.length, 1, "exactly one list grant, so there is one to audit");

    // Scoped by condition to the same products the read grant names — the isolation claim has to
    // survive this addition, not be widened by it.
    // Statements come back as Record<string, unknown> — reach into Condition through leafStrings,
    // which already walks an arbitrary nested shape and is what every other assertion here uses.
    const condition = lists[0].Condition as { StringLike?: Record<string, unknown> } | undefined;
    const prefixes = leafStrings(condition?.StringLike?.["s3:prefix"]);
    assert.deepStrictEqual(prefixes.slice().sort(), props.products.map((p) => `${p}/*`).sort(),
      "the list grant must be prefix-conditioned to this stack's own products");

    // ListBucket takes the BUCKET arn, never an object arn — but it must not be "*".
    for (const arn of leafStrings(lists[0].Resource)) {
      assert.ok(arn !== "*", "bucket-wide wildcard list grant");
      assert.ok(!arn.endsWith("/*"), `ListBucket takes a bucket arn, got an object arn: ${arn}`);
    }
  }
});
