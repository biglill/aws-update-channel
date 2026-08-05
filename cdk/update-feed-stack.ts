// One stack definition, instantiated once per isolation boundary.
//
// The design calls for two stacks rather than one feed with scoped tokens, and this file is the
// reason that is cheap: bucket, role, function and API are identical apart from three props, so the
// second boundary costs a `new UpdateFeedStack(...)` instead of a second hand-built stack that
// drifts. Isolation then rests on IAM — the workspace feed's role has no statement naming the AWS
// Control bucket, so no bug in handler.mjs can reach across.
//
// This construct carries no product configuration. Bucket names, product lists and stack names live
// in bin/app.ts, so extracting the kit to its own repo (Task 19) does not have to strip anything out
// of here first.
import {
  ArnFormat, CfnOutput, CfnParameter, CfnResource, Duration, RemovalPolicy, Stack, type StackProps,
} from "aws-cdk-lib";
import { HttpApi } from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as s3 from "aws-cdk-lib/aws-s3";
import type { Construct } from "constructs";
import { fileURLToPath } from "node:url";

// handler.mjs plus the two pure modules it imports, and nothing else. There is deliberately no
// node_modules in here: the nodejs20.x runtime provides @aws-sdk/*, which is what keeps the
// deployment zip a few kilobytes.
const FEED_SOURCE = fileURLToPath(new URL("../src/feed", import.meta.url));

export interface UpdateFeedStackProps extends StackProps {
  /** Physical bucket name. Also the default stem for the function and role names. */
  readonly bucketName: string;
  /** Products this stack serves. Becomes both the PRODUCTS env var and the role's read scope. */
  readonly products: string[];
  readonly functionName?: string;
  readonly roleName?: string;
  readonly apiName?: string;
  /**
   * The live resources already exist and are to be adopted by `cdk import` rather than created.
   * Retains them, so no rollback or replacement can tear down a feed that deployed apps poll on
   * every launch.
   */
  readonly importExisting?: boolean;
  /**
   * The bucket exists and this stack must NOT manage it — it is referenced by name only.
   *
   * Adopting a bucket means enforcing this template's settings on it, and one of those settings is
   * `BlockPublicAccess.BLOCK_ALL`. Internal App's bucket is still public on purpose: every installed
   * copy polls it, and `BlockPublicPolicy: true` neutralises the `PublicReadUpdates` policy the
   * moment it lands. So a deploy that adopted it would strand the entire fleet — silently, and
   * before the transitional build that moves them onto the authenticated feed had shipped.
   *
   * Set this for as long as a bucket must keep settings this template would overwrite. Clearing it
   * later is the cutover, and it is deliberately a separate, owner-triggered change.
   */
  readonly externalBucket?: boolean;
}

export class UpdateFeedStack extends Stack {
  readonly bucket: s3.IBucket;
  readonly feed: lambda.Function;
  readonly api: HttpApi;

  constructor(scope: Construct, id: string, props: UpdateFeedStackProps) {
    super(scope, id, props);

    const functionName = props.functionName ?? props.bucketName;
    const roleName = props.roleName ?? `${functionName}-fn`;
    const apiName = props.apiName ?? functionName;

    // The token map is a deploy-time parameter, never a literal. Rule 1 of this repo is that no key
    // reaches git, and NoEcho additionally keeps it out of the CloudFormation console, events and
    // `describe-stacks`. On an update CDK sends UsePreviousValue for parameters it was not given, so
    // routine deploys do not need the value in hand — but an out-of-band edit of the function's env
    // var IS reverted by the next deploy, so rotate with
    // `cdk deploy --parameters AccessTokens=...` rather than in the Lambda console.
    const accessTokens = new CfnParameter(this, "AccessTokens", {
      type: "String",
      noEcho: true,
      minLength: 1,
      // `cdk import` has no --parameters flag, so a stack with a required parameter cannot be
      // adopted at all. RF_IMPORT_PLACEHOLDER=1 supplies a throwaway default for that one command
      // and nothing else — a normal synth, test or deploy still has no default, so a deploy that
      // forgot the real token fails loudly instead of publishing a feed that 401s the whole fleet.
      //
      // Safe because import does not apply properties to adopted resources: the live function keeps
      // its real ACCESS_TOKENS throughout, and the deploy immediately after sets the intended value.
      ...(process.env.RF_IMPORT_PLACEHOLDER
        ? { default: "placeholder-replaced-by-the-deploy-that-follows-the-import" }
        : {}),
      // The example names only this stack's own products: a template is readable by anyone who can
      // describe the stack, and Stack B's should not so much as mention what Stack A serves.
      description:
        `JSON map of token to allowed products, e.g. {"tok":${JSON.stringify(props.products.slice(0, 1))}}. ` +
        "A bare comma-separated list is still accepted and grants this stack's products.",
    });

    // No enforceSSL. It would emit a Deny on `s3:*`, which is a wildcard this stack's own audit
    // refuses to distinguish from a grant, and it would attach a bucket policy the live workspace
    // bucket does not have — turning the adoption in Task 20 into a mutation of production. Nothing
    // reaches these objects except the feed role and the presigned URLs it mints, both HTTPS.
    this.bucket = props.externalBucket
      // Referenced, not declared: nothing about the live bucket appears in this template, so a
      // deploy cannot change its public-access, versioning or encryption settings. See
      // `externalBucket` for why that matters more than the consistency of managing both the same way.
      ? s3.Bucket.fromBucketName(this, "Updates", props.bucketName)
      : new s3.Bucket(this, "Updates", {
          bucketName: props.bucketName,
          blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
          encryption: s3.BucketEncryption.S3_MANAGED,
          versioned: true,
          // A bad publish overwrites the object the whole fleet is about to download; the previous
          // version is the rollback.
          removalPolicy: RemovalPolicy.RETAIN,
        });

    const role = new iam.Role(this, "FeedRole", {
      roleName,
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      description: `Read-only access to the ${props.products.join(", ")} prefixes.`,
    });

    // Per-prefix, not per-bucket. The prefix list is the whole isolation story inside a stack: the
    // workspace feed serves three products out of one bucket, and a bucket-wide grant would make the
    // list decorative the moment a fourth prefix appeared.
    role.addToPolicy(new iam.PolicyStatement({
      actions: ["s3:GetObject"],
      resources: props.products.map((product) => this.bucket.arnForObjects(`${product}/*`)),
    }));

    // s3:ListBucket, prefix-conditioned to exactly the same products. NOT so the feed can enumerate
    // anything — it never lists — but because WITHOUT it S3 answers a GetObject for a key that does
    // not exist with AccessDenied rather than NoSuchKey. It withholds existence from a caller that
    // cannot list, which collapses two opposite conditions into one error:
    //
    //   * this channel has nothing published yet          -> normal, and the client should back off
    //   * this role's prefix list is missing the product   -> a deploy fault, invisible to everyone
    //
    // The feed reported the second as the first, so a correctly published cli-tool-macos artifact
    // came back "nothing published on this channel yet" and sent the operator to re-publish an
    // object already sitting in the bucket. handler.mjs now separates the two (404 vs 502), and this
    // grant is what makes that separation MEANINGFUL — drop it and every unpublished channel starts
    // reporting itself as a misconfiguration instead.
    //
    // The condition keeps the isolation claim intact: the reach is still exactly this stack's own
    // product prefixes, and GetObject above remains the only way to read a byte.
    role.addToPolicy(new iam.PolicyStatement({
      actions: ["s3:ListBucket"],
      resources: [this.bucket.bucketArn],
      conditions: { StringLike: { "s3:prefix": props.products.map((p) => `${p}/*`) } },
    }));

    // Written out rather than taking AWSLambdaBasicExecutionRole, which grants logs on `*`. The
    // claim this stack makes is that the role's reach is what the template says it is, and a managed
    // policy arn hides half of it. For the same reason the Function's `logRetention` prop is unused:
    // it provisions a custom-resource Lambda holding logs:PutRetentionPolicy on every log group in
    // the account.
    role.addToPolicy(new iam.PolicyStatement({
      actions: ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"],
      resources: [this.formatArn({
        service: "logs",
        resource: "log-group",
        resourceName: `/aws/lambda/${functionName}:*`,
        arnFormat: ArnFormat.COLON_RESOURCE_NAME,
      })],
    }));

    this.feed = new lambda.Function(this, "Feed", {
      functionName,
      role,
      // nodejs20.x is the last runtime that hands @aws-sdk/* to the function, and handler.mjs
      // imports them expecting exactly that. A runtime bump means vendoring the SDK into the asset
      // first, so the two are one change and not two.
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: "index.handler",
      code: lambda.Code.fromAsset(FEED_SOURCE),
      memorySize: 256,
      timeout: Duration.seconds(15),
      description: `Authenticated update feed for ${props.products.join(", ")}.`,
      environment: {
        BUCKET: this.bucket.bucketName,
        PRODUCTS: props.products.join(","),
        // Both TTLs are stated even though handler.mjs defaults to the same numbers, because the
        // value a client's link expires after should be readable from the stack, not inferred from
        // the absence of an env var.
        URL_TTL_SECONDS: "900",
        URL_TTL_LARGE_SECONDS: "3600",
        ACCESS_TOKENS: accessTokens.valueAsString,
      },
    });

    // A single $default route. The route table lives in routes.mjs, so adding a channel is a code
    // change; if API Gateway enumerated the routes instead, the two could disagree and a client
    // would get a 404 from infrastructure that the handler believes it serves.
    //
    // NOT a Lambda Function URL — they are blocked in this account, and a correct AllowPublicInvoke
    // resource policy still returns AccessDeniedException. Do not retry that route.
    this.api = new HttpApi(this, "FeedApi", {
      apiName,
      description: `Update feed for ${props.products.join(", ")}.`,
      defaultIntegration: new HttpLambdaIntegration("FeedIntegration", this.feed),
    });

    if (props.importExisting) {
      const live: (CfnResource | undefined)[] = [
        // undefined when externalBucket — a referenced bucket has no CfnResource to retain, and it
        // needs none: a stack cannot delete what it never declared.
        this.bucket.node.defaultChild as CfnResource | undefined,
        role.node.defaultChild as CfnResource,
        this.feed.node.defaultChild as CfnResource,
        this.api.node.defaultChild as CfnResource,
        this.api.defaultStage?.node.defaultChild as CfnResource | undefined,
      ];
      for (const resource of live) resource?.applyRemovalPolicy(RemovalPolicy.RETAIN);
    }

    new CfnOutput(this, "FeedEndpoint", {
      value: this.api.apiEndpoint,
      description: "Base URL clients point at. Routes hang off /v1/{product}/…",
    });
  }
}
