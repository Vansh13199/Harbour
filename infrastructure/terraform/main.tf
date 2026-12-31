terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}
variable "stage" {
  type = string
  validation {
    condition     = contains(["staging", "production"], var.stage)
    error_message = "Choose staging or production."
  }
}
variable "account_id" {
  type = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "Expected AWS account number."
  }
}
variable "domain" {
  type    = string
  default = ""
}
variable "zone_id" {
  type    = string
  default = ""
}
variable "certificate_arn" {
  type    = string
  default = ""
  validation {
    condition     = var.domain == "" ? (var.certificate_arn == "" && var.zone_id == "") : (startswith(var.certificate_arn, "arn:aws:acm:us-east-1:") && var.zone_id != "")
    error_message = "Supply a domain, public hosted zone and us-east-1 ACM certificate together or omit all three for the CloudFront URL."
  }
}
variable "github_repo" { type = string }
variable "github_token" {
  type      = string
  sensitive = true
  default   = null # Already-connected Amplify apps are imported without a PAT.
}
variable "email_from" { type = string }
variable "admins" { type = list(string) }
variable "origin_token" {
  type      = string
  sensitive = true
  validation {
    condition     = length(var.origin_token) >= 40
    error_message = "Supply a random origin token."
  }
}
variable "tick_token" {
  type      = string
  sensitive = true
  validation {
    condition     = length(var.tick_token) >= 40 && var.tick_token != var.origin_token
    error_message = "Supply an independent random scheduler token."
  }
}
variable "drills" { default = false }
variable "offline" { default = false }
locals {
  primary = "ap-south-1"
  dr      = "ap-southeast-1"
  name    = "harbor-${var.stage}"
  origin  = "https://${var.domain != "" ? var.domain : aws_cloudfront_distribution.app.domain_name}"
  regions = toset([local.primary, local.dr])
  buckets = { for r in local.regions : r => "${local.name}-${var.account_id}-${r}" }
  origins = { for r in local.regions : r => module.region[r].origin }
  control = "arn:aws:dynamodb:${local.dr}:${var.account_id}:table/${aws_dynamodb_table.control.name}"
}
provider "aws" {
  region                      = local.primary
  allowed_account_ids         = var.offline ? null : [var.account_id]
  skip_credentials_validation = var.offline
  skip_requesting_account_id  = var.offline
  skip_metadata_api_check     = var.offline
  access_key                  = var.offline ? "offline-example-only" : null
  secret_key                  = var.offline ? "offline-example-only" : null
  default_tags { tags = { Project = local.name } }
}
resource "aws_dynamodb_table" "files" {
  name             = local.name
  billing_mode     = "PAY_PER_REQUEST"
  hash_key         = "pk"
  range_key        = "sk"
  stream_enabled   = true
  stream_view_type = "NEW_AND_OLD_IMAGES"
  dynamic "attribute" {
    for_each = { pk = "S", sk = "S", shard = "S", dueAt = "N" }
    content {
      name = attribute.key
      type = attribute.value
    }
  }
  global_secondary_index {
    name = "due"
    key_schema {
      attribute_name = "shard"
      key_type       = "HASH"
    }
    key_schema {
      attribute_name = "dueAt"
      key_type       = "RANGE"
    }
    projection_type = "ALL"
  }
  ttl {
    attribute_name = "ttl"
    enabled        = true
  }
  point_in_time_recovery { enabled = true }
  deletion_protection_enabled = var.stage == "production"
  replica {
    region_name                 = local.dr
    point_in_time_recovery      = true
    deletion_protection_enabled = var.stage == "production"
    propagate_tags              = true
  }
}
resource "aws_dynamodb_table" "control" {
  region       = local.dr
  name         = "${local.name}-control"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"
  dynamic "attribute" {
    for_each = toset(["pk", "sk"])
    content {
      name = attribute.value
      type = "S"
    }
  }
  point_in_time_recovery { enabled = true }
  deletion_protection_enabled = var.stage == "production"
}
resource "aws_dynamodb_table_item" "initial" {
  region     = local.dr
  table_name = aws_dynamodb_table.control.name
  hash_key   = "pk"
  range_key  = "sk"
  item       = jsonencode({ pk = { S = "CONTROL" }, sk = { S = "STATE" }, writer = { S = local.primary }, frozen = { BOOL = false } })
  lifecycle {
    ignore_changes  = [item]
    prevent_destroy = true
  }
}
module "region" {
  for_each   = local.regions
  source     = "./modules/region"
  id         = each.key
  account    = var.account_id
  name       = local.name
  bucket     = local.buckets[each.key]
  peer       = local.buckets[each.key == local.primary ? local.dr : local.primary]
  control    = local.control
  kvs        = aws_cloudfront_key_value_store.edge.arn
  sender     = var.email_from
  repo       = var.github_repo
  token      = var.github_token
  simulation = var.drills && var.stage == "staging"
}
resource "aws_s3_bucket_cors_configuration" "browser" {
  for_each = local.regions
  region   = each.key
  bucket   = module.region[each.key].versioned
  cors_rule {
    allowed_origins = [local.origin]
    allowed_methods = ["GET", "PUT", "HEAD"]
    allowed_headers = ["*"]
    expose_headers  = ["ETag", "Content-Length"]
  }
}
resource "aws_amplify_branch" "main" {
  for_each                    = local.regions
  region                      = each.key
  app_id                      = module.region[each.key].id
  branch_name                 = "main"
  framework                   = "Next.js - SSR"
  stage                       = var.stage == "production" ? "PRODUCTION" : "DEVELOPMENT"
  enable_auto_build           = false
  enable_pull_request_preview = false
  environment_variables = {
    MODE        = "aws", STAGE = var.stage, HARBOR_REGION = each.key, BUCKET = local.buckets[each.key], TABLE = aws_dynamodb_table.files.name, CONTROL = aws_dynamodb_table.control.name, ACCOUNT_ID = var.account_id,
    ORIGIN      = local.origin, EMAIL_FROM = var.email_from, ADMIN_EMAILS = join(",", var.admins), ALLOW_SIMULATION = tostring(var.stage == "staging" && var.drills),
    ORIGIN_HASH = sha256(var.origin_token), TICK_HASH = sha256(var.tick_token), KVS_ARN = aws_cloudfront_key_value_store.edge.arn,
    MUMBAI_URL  = "https://${local.origins[local.primary]}", SINGAPORE_URL = "https://${local.origins[local.dr]}"
  }
}
output "apps" { value = { for r, m in module.region : r => m.id } }
output "origins" { value = local.origins }
output "url" { value = local.origin }
