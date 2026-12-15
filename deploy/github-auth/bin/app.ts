/*
    CDK app for the KiCanvas "Sign in with GitHub" token exchange Lambda.
    Deploy with ../deploy.sh, which fetches the pinned bws binary first.
*/

import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import {
    App,
    CfnOutput,
    Duration,
    Stack,
    Tags,
    type StackProps,
} from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import type { Construct } from "constructs";

interface GitHubAuthStackProps extends StackProps {
    /** Bitwarden project holding KICANVAS_GITHUB_CLIENT_ID/_SECRET. */
    bwsProjectId: string;
    /** SSM SecureString holding the Lambda's bws machine-account token. */
    bwsTokenParam: string;
    /** Origins KiCanvas is served from. */
    allowedOrigins: string[];
    /** Caps concurrent executions (and so cost); 0 to not reserve. */
    reservedConcurrency: number;
}

class KiCanvasGitHubAuthStack extends Stack {
    constructor(scope: Construct, id: string, props: GitHubAuthStackProps) {
        super(scope, id, props);

        const lambda_dir = fileURLToPath(new URL("../lambda", import.meta.url));
        if (!existsSync(`${lambda_dir}/bws`)) {
            throw new Error(
                "lambda/bws is missing: deploy with ./deploy.sh, which downloads and verifies it",
            );
        }

        const fn = new lambda.Function(this, "TokenExchange", {
            description:
                "KiCanvas Sign in with GitHub: exchanges OAuth codes for GitHub App user tokens",
            runtime: lambda.Runtime.NODEJS_22_X,
            architecture: lambda.Architecture.ARM_64,
            handler: "index.handler",
            code: lambda.Code.fromAsset(lambda_dir),
            memorySize: 256,
            timeout: Duration.seconds(20),
            reservedConcurrentExecutions:
                props.reservedConcurrency > 0
                    ? props.reservedConcurrency
                    : undefined,
            environment: {
                ALLOWED_ORIGINS: props.allowedOrigins.join(","),
                BWS_PROJECT_ID: props.bwsProjectId,
                BWS_TOKEN_PARAM: props.bwsTokenParam,
            },
            logGroup: new logs.LogGroup(this, "Logs", {
                retention: logs.RetentionDays.ONE_MONTH,
            }),
        });

        // The parameter is a SecureString encrypted with the AWS managed
        // aws/ssm key, so no KMS grant is needed.
        fn.addToRolePolicy(
            new iam.PolicyStatement({
                actions: ["ssm:GetParameter"],
                resources: [
                    this.formatArn({
                        service: "ssm",
                        resource: "parameter",
                        resourceName: props.bwsTokenParam.replace(/^\//, ""),
                    }),
                ],
            }),
        );

        // Public URL: the browser calls it directly. CORS here is what makes
        // browsers accept the responses; the handler checks Origin too.
        const url = fn.addFunctionUrl({
            authType: lambda.FunctionUrlAuthType.NONE,
            cors: {
                allowedOrigins: props.allowedOrigins,
                allowedMethods: [lambda.HttpMethod.POST],
                allowedHeaders: ["content-type"],
                maxAge: Duration.hours(1),
            },
        });

        new CfnOutput(this, "AuthUrl", {
            value: url.url,
            description:
                "Set as github-auth-url on <kc-kicanvas-shell> in docs/overrides/standalone.html",
        });
    }
}

const app = new App();

const bwsProjectId = app.node.tryGetContext("bwsProjectId") as
    | string
    | undefined;
if (!bwsProjectId) {
    throw new Error("Missing context bwsProjectId (deploy.sh sets it)");
}

const stack = new KiCanvasGitHubAuthStack(app, "KiCanvasGitHubAuth", {
    env: {
        account: process.env["CDK_DEFAULT_ACCOUNT"],
        region: process.env["CDK_DEFAULT_REGION"] ?? "us-west-2",
    },
    bwsProjectId,
    bwsTokenParam: app.node.tryGetContext("bwsTokenParam") as string,
    allowedOrigins: (app.node.tryGetContext("allowedOrigins") as string)
        .split(",")
        .map((s) => s.trim()),
    reservedConcurrency: Number(
        app.node.tryGetContext("reservedConcurrency") ?? 0,
    ),
});
Tags.of(stack).add("project", "kicanvas");
