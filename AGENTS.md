# SaveRelay repository instructions

<!-- postman-cli:installation:start -->
Postman CLI is installed on this device, and can be used for API Engineering work.
<!-- postman-cli:installation:end -->

## Versioning and releases

- Follow [Semantic Versioning 2.0.0](https://semver.org/) for app versions.
- Use `MAJOR.MINOR.PATCH-rc.N` for release candidates, starting at `rc.1`. For example, the package version `0.1.18-rc.1` uses the Git tag `v0.1.18-rc.1`.
- Publish release candidates as GitHub pre-releases. The Windows workflow builds and smoke-tests the installer and publishes it with the blockmap and update manifest.
- Publish the final `MAJOR.MINOR.PATCH` version as a stable GitHub release. Keep the stable release current on GitHub while candidates are available through the app's beta opt-in.
