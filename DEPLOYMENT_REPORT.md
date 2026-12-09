# Deployment report — 1.3.12

The current technical findings, cPanel settings, test evidence and limitations are in [PRODUCTION_AUDIT.md](PRODUCTION_AUDIT.md). The incident recovery and secret verification commands are in [PRODUCTION_RECOVERY.md](PRODUCTION_RECOVERY.md).

Production target is https://bebest.am. The managed Application Root is employees-app, the deployment checkout is repositories/smarttech-pm and the Document Root is bebest.am, all relative to the account home.

The production Passenger error 82f68870 still requires the provider's corresponding startup log. Passing CI does not establish production recovery. Original encryption keys and live data must be verified before approved deployment.
