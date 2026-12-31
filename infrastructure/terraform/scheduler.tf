locals {
  jobs = {
    tick        = { url = "https://${local.origins[local.dr]}/api/internal/tick", schedule = "rate(1 minute)" }
    maintenance = { url = "https://${local.origins[local.dr]}/api/internal/maintenance", schedule = "rate(5 minutes)" }
  }
}
resource "aws_cloudwatch_event_connection" "internal" {
  region             = local.dr
  name               = "${local.name}-internal"
  authorization_type = "API_KEY"
  auth_parameters {
    api_key {
      key   = "x-harbor-tick"
      value = var.tick_token
    }
  }
}
resource "aws_iam_role" "http" {
  name               = "${local.name}-http"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "states.amazonaws.com" }, Action = "sts:AssumeRole", Condition = { StringEquals = { "aws:SourceAccount" = var.account_id }, ArnLike = { "aws:SourceArn" = "arn:aws:states:${local.dr}:${var.account_id}:stateMachine:${local.name}-*" } } }] })
}
resource "aws_iam_role_policy" "http" {
  role = aws_iam_role.http.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = "states:InvokeHTTPEndpoint", Resource = "arn:aws:states:${local.dr}:${var.account_id}:stateMachine:${local.name}-*", Condition = { StringEquals = { "states:HTTPMethod" = "POST", "states:HTTPEndpoint" = [for j in local.jobs : j.url] } } },
    { Effect = "Allow", Action = "events:RetrieveConnectionCredentials", Resource = aws_cloudwatch_event_connection.internal.arn },
    { Effect = "Allow", Action = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"], Resource = aws_cloudwatch_event_connection.internal.secret_arn }
  ] })
}
resource "aws_sfn_state_machine" "request" {
  for_each   = local.jobs
  region     = local.dr
  name       = "${local.name}-${each.key}"
  role_arn   = aws_iam_role.http.arn
  definition = jsonencode({ StartAt = "Run", States = { Run = { Type = "Task", Resource = "arn:aws:states:::http:invoke", Parameters = { ApiEndpoint = each.value.url, Method = "POST", Authentication = { ConnectionArn = aws_cloudwatch_event_connection.internal.arn }, RequestBody = {} }, TimeoutSeconds = 55, End = true } } })
  depends_on = [aws_iam_role_policy.http]
}
resource "aws_iam_role" "timer" {
  name               = "${local.name}-scheduler"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Principal = { Service = "scheduler.amazonaws.com" }, Action = "sts:AssumeRole", Condition = { StringEquals = { "aws:SourceAccount" = var.account_id, "aws:SourceArn" = "arn:aws:scheduler:${local.dr}:${var.account_id}:schedule-group/default" } } }] })
}
resource "aws_iam_role_policy" "timer" {
  role   = aws_iam_role.timer.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = "states:StartExecution", Resource = [for r in aws_sfn_state_machine.request : r.arn] }] })
}
variable "enable_schedules" {
  description = "Start tick and maintenance only after verifying both regional builds and API routes."
  type        = bool
  default     = false
  nullable    = false
}

resource "aws_scheduler_schedule" "job" {
  for_each            = local.jobs
  state               = var.enable_schedules ? "ENABLED" : "DISABLED"
  region              = local.dr
  name                = "${local.name}-${each.key}"
  schedule_expression = each.value.schedule
  flexible_time_window { mode = "OFF" }
  target {
    arn      = aws_sfn_state_machine.request[each.key].arn
    role_arn = aws_iam_role.timer.arn
    retry_policy {
      maximum_event_age_in_seconds = 60
      maximum_retry_attempts       = 0
    }
  }
  depends_on = [aws_iam_role_policy.timer, aws_amplify_branch.main, aws_dynamodb_table_item.initial]
}
resource "aws_cloudwatch_metric_alarm" "controller" {
  for_each            = local.jobs
  region              = local.dr
  alarm_name          = "${local.name}-${each.key}-missing"
  namespace           = "AWS/States"
  metric_name         = "ExecutionsSucceeded"
  dimensions          = { StateMachineArn = aws_sfn_state_machine.request[each.key].arn }
  statistic           = "Sum"
  period              = each.key == "tick" ? 180 : 900
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
}
