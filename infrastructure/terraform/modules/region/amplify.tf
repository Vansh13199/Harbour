locals {
  amplify_trust = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "amplify.amazonaws.com" }, Action = "sts:AssumeRole", Condition = { StringEquals = { "aws:SourceAccount" = var.account }, ArnLike = { "aws:SourceArn" = "arn:aws:amplify:${var.id}:${var.account}:apps/*" } } }] })
}
resource "aws_iam_role" "ssr" {
  name               = "${local.label}-ssr"
  assume_role_policy = local.amplify_trust
}
resource "aws_iam_role_policy" "ssr" {
  role = aws_iam_role.ssr.id
  policy = jsonencode({ Version = "2012-10-17", Statement = concat([
    # Application deletes use revisioned tombstones. Only TTL removes rows.
    { Effect = "Allow", Action = ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem"], Resource = local.table },
    { Effect = "Allow", Action = "dynamodb:Query", Resource = "${local.table}/index/due" },
    { Effect = "Allow", Action = "dynamodb:DescribeTable", Resource = [for r in ["ap-south-1", "ap-southeast-1"] : "arn:aws:dynamodb:${r}:${var.account}:table/${var.name}"] },
    { Effect = "Allow", Action = ["dynamodb:GetItem", "dynamodb:ConditionCheckItem"], Resource = var.control, Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["CONTROL"] } } },
    { Effect = "Allow", Action = "dynamodb:Query", Resource = var.control, Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["HISTORY"] } } },
    # Mumbai records ticket outcomes. Only the remote verifier can remove them.
    { Effect = "Allow", Action = local.dr ? ["dynamodb:Query", "dynamodb:DeleteItem"] : ["dynamodb:UpdateItem"], Resource = var.control, Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["PENDING"] } } },
    { Effect = "Allow", Action = ["s3:ListBucket"], Resource = local.bucket },
    { Effect = "Allow", Action = ["s3:GetReplicationConfiguration"], Resource = [local.bucket, local.peer] },
    { Effect = "Allow", Action = ["s3:GetObject", "s3:GetObjectTagging", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"], Resource = "${local.bucket}/*/*" },
    { Effect = "Allow", Action = "ses:SendEmail", Resource = "arn:aws:ses:${var.id}:${var.account}:identity/${var.sender}", Condition = { StringEquals = { "ses:FromAddress" = var.sender } } },
    { Effect = "Allow", Action = ["cloudwatch:GetMetricStatistics", "ce:GetCostAndUsage"], Resource = "*" }
    ], local.dr ? [
    { Effect = "Allow", Action = ["cloudfront-keyvaluestore:DescribeKeyValueStore", "cloudfront-keyvaluestore:GetKey", "cloudfront-keyvaluestore:PutKey"], Resource = var.kvs }] : [], local.dr ? [
    { Effect = "Allow", Action = tolist(["dynamodb:UpdateItem"]), Resource = var.control, Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["CONTROL"] } } },
    { Effect = "Allow", Action = tolist(["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:PutItem"]), Resource = var.control, Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["HISTORY"] } } }
  ] : [], var.simulation && !local.dr ? [{ Effect = "Allow", Action = "dynamodb:UpdateItem", Resource = var.control, Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["CONTROL"], "dynamodb:Attributes" = ["pk", "sk", "drillAt", "drillBy", "writer", "frozen"] } } }] : []) })
}
resource "aws_iam_role" "logs" {
  name               = "${local.label}-logs"
  assume_role_policy = local.amplify_trust
}
resource "aws_iam_role_policy" "logs" {
  role   = aws_iam_role.logs.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:DescribeLogStreams", "logs:PutLogEvents"], Resource = "arn:aws:logs:${var.id}:${var.account}:log-group:/aws/amplify/${aws_amplify_app.web.id}*" }] })
}
resource "aws_amplify_app" "web" {
  region                      = var.id
  platform                    = "WEB_COMPUTE"
  name                        = local.label
  repository                  = var.repo
  access_token                = var.token
  compute_role_arn            = aws_iam_role.ssr.arn
  iam_service_role_arn        = aws_iam_role.logs.arn
  enable_auto_branch_creation = false
  enable_branch_auto_build    = false
  environment_variables       = { AMPLIFY_MONOREPO_APP_ROOT = "apps/web" }
  build_spec                  = file("${path.root}/../../amplify.yml")
  custom_headers              = yamlencode({ customHeaders = [{ pattern = "/api/**", headers = [{ key = "Cache-Control", value = "private, no-store, max-age=0" }] }] })
  cache_config { type = "AMPLIFY_MANAGED_NO_COOKIES" }
}
output "id" { value = aws_amplify_app.web.id }
# Amplify Hosting has its own edge. Terminate the outer distribution at a
# regional HTTP API so the integration opens a fresh request to Amplify.
resource "aws_apigatewayv2_api" "origin" {
  region        = var.id
  name          = local.label
  protocol_type = "HTTP"
}
resource "aws_apigatewayv2_integration" "web" {
  region                 = var.id
  api_id                 = aws_apigatewayv2_api.origin.id
  integration_type       = "HTTP_PROXY"
  integration_method     = "ANY"
  integration_uri        = "https://main.${aws_amplify_app.web.default_domain}"
  payload_format_version = "1.0"
  timeout_milliseconds   = 30000
  request_parameters     = { "overwrite:path" = "$request.path" }
}
resource "aws_apigatewayv2_route" "web" {
  region    = var.id
  api_id    = aws_apigatewayv2_api.origin.id
  route_key = "$default"
  target    = "integrations/${aws_apigatewayv2_integration.web.id}"
}
resource "aws_apigatewayv2_stage" "live" {
  region      = var.id
  api_id      = aws_apigatewayv2_api.origin.id
  name        = "$default"
  auto_deploy = true
}
output "origin" { value = trimprefix(aws_apigatewayv2_api.origin.api_endpoint, "https://") }
