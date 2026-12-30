import { Construct } from "constructs";
import { CfnOutput } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import { githubActionsPrincipal, githubOidcProvider } from "./github-oidc";

export interface AppChangelogProps {
  /** The existing CDN origin bucket (shared with geo-tz data, GPS and the update manifest). */
  readonly bucket: s3.IBucket;
  /**
   * OIDC `sub` claim patterns allowed to publish the page, matched with
   * StringLike. NOT plain "owner/repo" - see `cdk/README.md`, "Who may
   * publish: the OIDC subject is not a repo name".
   */
  readonly githubSubjectPatterns: readonly string[];
  /**
   * The account's existing GitHub Actions OIDC provider. An account may hold
   * only ONE provider for `token.actions.githubusercontent.com`, so when the GPS
   * publisher is also in the stack this MUST be its provider rather than a new
   * one.
   */
  readonly oidcProvider?: iam.IOpenIdConnectProvider;
  /** The one object the role may write. Defaults to "app/changelog.html". */
  readonly key?: string;
}

/**
 * Lets the GeoSpoof app repo (geospoof-ios, private) publish its public
 * release notes page, which geospoof.com/changelog reads.
 *
 * Its `.github/workflows/release-notes.yml` renders `CHANGELOG.md` and uploads
 * one object, `app/changelog.html`, with `Cache-Control: public, max-age=300`.
 * The role gets `s3:PutObject` on exactly that key and nothing else: no other
 * key, no read, no delete and no CloudFront invalidation. The distribution's
 * default behaviour (CACHING_OPTIMIZED) honours the origin's `Cache-Control`,
 * so the edge picks up a new page within five minutes without one.
 *
 * The role name is fixed so the workflow can name its ARN directly, with no
 * Actions variable to keep in step.
 */
export class AppChangelog extends Construct {
  readonly publishRole: iam.Role;
  readonly key: string;

  constructor(scope: Construct, id: string, props: AppChangelogProps) {
    super(scope, id);
    this.key = props.key ?? "app/changelog.html";

    const provider = githubOidcProvider(this, "GithubOidc", {
      existing: props.oidcProvider,
    });

    const publishRole = new iam.Role(this, "PublishRole", {
      roleName: "geospoof-app-changelog-publish",
      assumedBy: githubActionsPrincipal("AppChangelog", provider, props.githubSubjectPatterns),
      description: `GitHub Actions publish role for the GeoSpoof app changelog -> CDN (${props.githubSubjectPatterns.length} trusted subject pattern(s))`,
    });

    // Least privilege: one action on one object. Not grantCdnPublish, which adds
    // a CloudFront invalidation this page doesn't need (see the class comment).
    publishRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3:PutObject"],
        resources: [props.bucket.arnForObjects(this.key)],
      })
    );
    this.publishRole = publishRole;

    new CfnOutput(this, "AppChangelogPublishRoleArn", {
      value: publishRole.roleArn,
      description: "named in geospoof-ios .github/workflows/release-notes.yml",
    });
    new CfnOutput(this, "AppChangelogUrl", {
      value: `https://cdn.geospoof.com/${this.key}`,
      description: "The app's public release notes, read by geospoof.com/changelog.",
    });
  }
}
