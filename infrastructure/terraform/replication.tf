resource "aws_s3_bucket_replication_configuration" "mirror" {
  for_each = local.regions
  region   = each.key
  role     = module.region[each.key].replicator
  bucket   = module.region[each.key].versioned
  rule {
    id       = "mirror"
    priority = 1
    status   = "Enabled"
    filter { prefix = "" }
    delete_marker_replication { status = "Enabled" }
    source_selection_criteria {
      replica_modifications { status = "Enabled" }
    }
    destination {
      bucket        = "arn:aws:s3:::${module.region[each.key == local.primary ? local.dr : local.primary].versioned}"
      storage_class = "STANDARD"
      # An event threshold is only valid with paid Replication Time Control.
      metrics { status = "Enabled" }
    }
  }
}
