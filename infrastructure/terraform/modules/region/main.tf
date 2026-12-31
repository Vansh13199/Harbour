variable "name" { type = string }
variable "id" { type = string }
variable "account" { type = string }
variable "bucket" { type = string }
variable "peer" { type = string }
variable "control" { type = string }
variable "sender" { type = string }
variable "kvs" { type = string }
variable "simulation" { type = bool }
variable "repo" { type = string }
variable "token" {
  type      = string
  sensitive = true
}
locals {
  label  = "${var.name}-${var.id}"
  table  = "arn:aws:dynamodb:${var.id}:${var.account}:table/${var.name}"
  bucket = "arn:aws:s3:::${var.bucket}"
  peer   = "arn:aws:s3:::${var.peer}"
  dr     = var.id == "ap-southeast-1"
  rule   = "arn:aws:events:${var.id}:${var.account}:rule/DO-NOT-DELETE-AmazonGuardDutyMalwareProtectionS3*"
}
resource "aws_s3_bucket" "files" {
  region = var.id
  bucket = var.bucket
}
resource "aws_s3_bucket_public_access_block" "private" {
  region                  = var.id
  bucket                  = aws_s3_bucket.files.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
resource "aws_s3_bucket_policy" "tls" {
  region = var.id
  bucket = aws_s3_bucket.files.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Deny", Principal = "*", Action = "s3:*", Resource = [local.bucket, "${local.bucket}/*"], Condition = { Bool = { "aws:SecureTransport" = "false", "aws:PrincipalIsAWSService" = "false" } } }] })
}
resource "aws_s3_bucket_server_side_encryption_configuration" "files" {
  region = var.id
  bucket = aws_s3_bucket.files.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}
resource "aws_s3_bucket_versioning" "files" {
  region = var.id
  bucket = aws_s3_bucket.files.id
  versioning_configuration { status = "Enabled" }
}
resource "aws_s3_bucket_lifecycle_configuration" "cleanup" {
  region = var.id
  bucket = aws_s3_bucket_versioning.files.bucket
  rule {
    id     = "cleanup"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload { days_after_initiation = 2 }
    noncurrent_version_expiration { noncurrent_days = 7 }
  }
  rule {
    id     = "expire-probes"
    status = "Enabled"
    filter { prefix = "_probe/" }
    expiration { days = 2 }
  }
}
resource "aws_s3_bucket_metric" "requests" {
  region = var.id
  bucket = aws_s3_bucket.files.id
  name   = "all"
}
resource "aws_iam_role" "replicate" {
  name               = "${local.label}-crr"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "s3.amazonaws.com" }, Action = "sts:AssumeRole", Condition = { StringEquals = { "aws:SourceAccount" = var.account }, ArnLike = { "aws:SourceArn" = local.bucket } } }] })
}
resource "aws_iam_role_policy" "replicate" {
  role = aws_iam_role.replicate.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = ["s3:GetReplicationConfiguration", "s3:ListBucket"], Resource = local.bucket },
    { Effect = "Allow", Action = ["s3:GetObjectVersionForReplication", "s3:GetObjectVersionAcl", "s3:GetObjectVersionTagging"], Resource = "${local.bucket}/*" },
    { Effect = "Allow", Action = ["s3:ReplicateObject", "s3:ReplicateDelete", "s3:ReplicateTags"], Resource = "${local.peer}/*" }
  ] })
}
resource "aws_iam_role" "scan" {
  name               = "${local.label}-scan"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "malware-protection-plan.guardduty.amazonaws.com" }, Action = "sts:AssumeRole", Condition = { StringEquals = { "aws:SourceAccount" = var.account } } }] })
}
resource "aws_iam_role_policy" "scan" {
  role = aws_iam_role.scan.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = ["events:PutRule", "events:DeleteRule", "events:PutTargets", "events:RemoveTargets"], Resource = local.rule, Condition = { StringEquals = { "events:ManagedBy" = "malware-protection-plan.guardduty.amazonaws.com" } } },
    { Effect = "Allow", Action = ["events:DescribeRule", "events:ListTargetsByRule"], Resource = local.rule },
    { Effect = "Allow", Action = ["s3:GetObject", "s3:GetObjectVersion", "s3:PutObjectTagging", "s3:GetObjectTagging", "s3:PutObjectVersionTagging", "s3:GetObjectVersionTagging"], Resource = "${local.bucket}/*" },
    { Effect = "Allow", Action = ["s3:ListBucket", "s3:GetBucketNotification", "s3:PutBucketNotification"], Resource = local.bucket },
    { Effect = "Allow", Action = ["s3:PutObject"], Resource = "${local.bucket}/malware-protection-resource-validation-object" }
  ] })
}
resource "aws_guardduty_malware_protection_plan" "files" {
  region = var.id
  role   = aws_iam_role.scan.arn
  protected_resource {
    s3_bucket { bucket_name = aws_s3_bucket.files.id }
  }
  actions {
    tagging { status = "ENABLED" }
  }
  depends_on = [aws_iam_role_policy.scan]
}
output "versioned" { value = aws_s3_bucket_versioning.files.bucket }
output "replicator" {
  value      = aws_iam_role.replicate.arn
  depends_on = [aws_iam_role_policy.replicate]
}
