resource "aws_cloudfront_key_value_store" "edge" { name = local.name }
resource "aws_cloudfrontkeyvaluestore_key" "active" {
  key_value_store_arn = aws_cloudfront_key_value_store.edge.arn
  key                 = "active-region"
  value               = local.primary
  lifecycle {
    ignore_changes  = [value]
    prevent_destroy = true
  }
}
resource "aws_cloudfront_function" "route" {
  name                         = "${local.name}-region"
  runtime                      = "cloudfront-js-2.0"
  code                         = file("${path.module}/edge.js")
  publish                      = true
  key_value_store_associations = [aws_cloudfront_key_value_store.edge.arn]
}
resource "aws_cloudfront_distribution" "app" {
  enabled         = true
  aliases         = var.domain == "" ? [] : [var.domain]
  http_version    = "http2and3"
  is_ipv6_enabled = true
  dynamic "origin" {
    for_each = local.origins
    content {
      origin_id   = origin.key
      domain_name = origin.value
      custom_header {
        name  = "x-harbor-origin-token"
        value = var.origin_token
      }
      custom_origin_config {
        http_port              = 80
        https_port             = 443
        origin_protocol_policy = "https-only"
        origin_ssl_protocols   = ["TLSv1.2"]
        origin_read_timeout    = 60
      }
    }
  }
  default_cache_behavior {
    target_origin_id       = local.primary
    allowed_methods        = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]
    cached_methods         = ["GET", "HEAD"]
    viewer_protocol_policy = "redirect-to-https"
    # CachingDisabled and AllViewerExceptHostHeader (including Authorization).
    cache_policy_id          = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
    origin_request_policy_id = "b689b0a8-53d0-40ab-baf2-68738e2966ac"
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.route.arn
    }
  }
  dynamic "custom_error_response" {
    for_each = toset(["400", "403", "404", "405", "414", "416", "500", "501", "502", "503", "504"])
    content {
      error_code            = tonumber(custom_error_response.key)
      error_caching_min_ttl = 0
    }
  }
  viewer_certificate {
    cloudfront_default_certificate = var.domain == ""
    acm_certificate_arn            = var.domain == "" ? null : var.certificate_arn
    ssl_support_method             = var.domain == "" ? null : "sni-only"
    minimum_protocol_version       = var.domain == "" ? "TLSv1" : "TLSv1.2_2021"
  }
  restrictions {
    geo_restriction { restriction_type = "none" }
  }
  depends_on = [aws_cloudfrontkeyvaluestore_key.active]
}
resource "aws_route53_record" "site" {
  for_each = var.domain == "" ? toset([]) : toset(["A", "AAAA"])
  name     = var.domain
  zone_id  = var.zone_id
  type     = each.key
  alias {
    name                   = aws_cloudfront_distribution.app.domain_name
    zone_id                = aws_cloudfront_distribution.app.hosted_zone_id
    evaluate_target_health = false
  }
}
