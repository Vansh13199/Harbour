locals {
  amplify_trust = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "amplify.amazonaws.com" }, Action = "sts:AssumeRole", Condition = { StringEquals = { "aws:SourceAccount" = var.account }, ArnLike = { "aws:SourceArn" = "arn:aws:amplify:${var.id}:${var.account}:apps/*" } } }] })
}
resource "aws_iam_role" "ssr" {
  name               = "${local.label}-ssr"
  assume_role_policy = local.amplify_trust
}
resource "aws_iam_role_policy" "ssr" {
  role = aws_iam_role.ssr.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    # Application deletes use revisioned tombstones. Only TTL removes rows.
    { Effect = "Allow", Action = ["dynamodb:GetItem", "dynamodb:Query"], Resource = local.table },
    { Effect = "Allow", Action = "dynamodb:ConditionCheckItem", Resource = local.table, Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["CONTROL"] } } },
    { Effect = "Allow", Action = "dynamodb:PutItem", Resource = local.table, Condition = { "ForAllValues:StringNotEquals" = { "dynamodb:LeadingKeys" = ["CONTROL", "HISTORY", "MIGRATION"] } } },
    { Effect = "Allow", Action = "dynamodb:Query", Resource = "${local.table}/index/due" },
    { Effect = "Allow", Action = "dynamodb:DescribeTable", Resource = [for r in ["ap-south-1", "ap-southeast-1"] : "arn:aws:dynamodb:${r}:${var.account}:table/${var.name}"] },
    { Effect = "Allow", Action = ["s3:ListBucket"], Resource = local.bucket },
    { Effect = "Allow", Action = ["s3:GetReplicationConfiguration"], Resource = [local.bucket, local.peer] },
    { Effect = "Allow", Action = ["s3:GetObject", "s3:GetObjectTagging", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"], Resource = "${local.bucket}/*/*" },
    { Effect = "Allow", Action = "ses:SendEmail", Resource = concat(["arn:aws:ses:${var.ses_region}:${var.account}:identity/${var.sender}"], var.ses_configuration_set == "" ? [] : ["arn:aws:ses:${var.ses_region}:${var.account}:configuration-set/${var.ses_configuration_set}"]), Condition = { StringEquals = { "ses:FromAddress" = var.sender } } },
    { Effect = "Allow", Action = ["cloudwatch:GetMetricStatistics", "ce:GetCostAndUsage"], Resource = "*" }
  ] })
}
resource "aws_iam_role" "logs" {
  name               = "${local.label}-logs"
  assume_role_policy = local.amplify_trust
}
resource "aws_iam_role_policy" "logs" {
  role = aws_iam_role.logs.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = "logs:DescribeLogGroups", Resource = "*", Condition = { StringEquals = { "aws:RequestedRegion" = var.id } } },
    { Effect = "Allow", Action = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:DescribeLogStreams", "logs:PutLogEvents"], Resource = "arn:aws:logs:${var.id}:${var.account}:log-group:/aws/amplify/${aws_amplify_app.web.id}*" }
  ] })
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
  custom_headers = jsonencode({
    applications = [{
      appRoot       = "apps/web"
      customHeaders = [{ pattern = "/api/**", headers = [{ key = "Cache-Control", value = "private, no-store, max-age=0" }] }]
    }]
  })
  cache_config { type = "AMPLIFY_MANAGED_NO_COOKIES" }
}
output "id" { value = aws_amplify_app.web.id }
output "origin" { value = "main.${aws_amplify_app.web.default_domain}" }
