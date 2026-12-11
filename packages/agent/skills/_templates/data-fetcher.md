---
name: my-data-fetcher
description: Fetches data from an external source and stores observations as memories
version: 0.1.0
execution: agent
trigger:
  type: interval
  interval_ms: 3600000
tags: [data, sync]
requires:
  env: []
config:
  source_url:
    type: string
    description: "URL or identifier of the data source"
---

# Data Fetcher

Use the available tools to fetch data from the configured source. Parse the response
and return a structured list of observations. Each observation should include:

- A clear subject line
- The relevant data points
- A timestamp if available

Focus on new or changed data since the last run.
