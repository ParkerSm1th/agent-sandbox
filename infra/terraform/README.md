# Terraform (Cloudflare)

This directory is the Terraform root for Cloudflare resources:

- Worker scripts/routes for `control-plane` and `web`
- Durable Object namespace bindings
- D1 database bindings
- Environment variables and secrets references

MVP note: this scaffold intentionally leaves provider credentials and account IDs as variables.
