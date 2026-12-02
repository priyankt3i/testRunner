# Changelog

All notable changes to this project will be documented in this file.

## 0.2.0 - 2026-12-02

### Changed
- All icons now use VS Code's built-in theme icons, so they match light, dark, and high-contrast themes. The Debug action now uses the standard debug icon instead of a second green play button.
- Hover actions now depend on state: Run/Debug for idle suites, Stop only while running. A Stop All button replaces Run All while suites are running.
- Suites show passed / failed / stopped icons and a short "passed · 5m ago" description; details are in the tooltip.
- Clicking a suite opens the XML file. Workspace folders start expanded, and single-child folder chains (e.g. `src/test/resources`) are compacted.
- Select Test Category, Show Output, and Settings moved to the view's `…` menu.
- Editor and Explorer context menus only show TestNG actions on detected suite files (no longer on `pom.xml` and every other XML). Added a Run/Debug button to the editor title bar for suite files.
- Welcome messages in the sidebar when no folder is open or no suites were found.
- The status bar item only appears when Maven/Java are missing or suites are running.
- New Activity Bar icon drawn for 24px so it stays crisp.
- `testngRunner.testCategoryMode` now defaults to `all`. The prompt includes an "All tests" option.
- Each suite's log file now contains only its latest run, instead of growing forever.

### Added
- Maven wrapper (`mvnw` / `mvnw.cmd`) support, enabled by `testngRunner.useMavenWrapper` (default on).
- `testngRunner.testCategoryProperty` to choose the property that receives the category (e.g. `groups`).
- Suite list refreshes automatically when XML files change.
- Progress indicator on the view while suites run, and a pass/fail summary after batch runs.
- Notification with Show Output / Open Log when a suite fails.
- Prompt to install Debugger for Java when debugging without it.

### Fixed
- Select Test Category saved `[object Object]` to the wrong setting key, so the chosen category was never used.
- In `prompt` mode, projects without `@Test(groups = ...)` could not run any suite.
- Maven Home / Java Home paths containing spaces (e.g. `C:\Program Files\...`) failed to run.
- On Windows, setting Maven Home or Java Home hid the rest of `Path` from Maven, because a second `PATH` variable was created.
- Missing Maven was not detected when starting a run.
- Startup no longer blocks the extension host by synchronously running `mvn -v` and `java -version`, and no longer shows a warning popup on every startup.
- Maven/Surefire processes are stopped when the VS Code window closes instead of being left running.
- Stopping a suite during a folder or run-all batch now cancels the rest of the batch instead of starting the next suite.
- Re-running a suite right after stopping it no longer shows it as idle while it is still running.
- Suite scanning reads files asynchronously and only the first 16 KB of each XML file.
- Debug attach now waits up to 2 minutes for Maven to compile and start Surefire (was 20 seconds).

## 0.1.8 - 2026-10-19

### Added
- Run and debug TestNG suites from the XML editor's right-click context menu.
- Suite discovery for XML files whose root element is `<suite>`, even when the TestNG `DOCTYPE` declaration is omitted.

## 0.1.7 - 2026-10-06

### Fixed
- Replaced the Activity Bar icon with a scalable, themeable SVG version of the checklist and pencil logo.

## 0.1.6 - 2026-10-05

### Fixed
- Stopping a debug suite now also terminates the process listening on its JDWP port if Surefire's forked JVM survives Maven process-tree cleanup.
- Unix suite stops now run Maven in a separate process group so the full process tree can be signaled.
- Cancelling the test category prompt no longer starts an unfiltered run.
- Maven Home is added to PATH using the current platform's path separator.
- Suite discovery now assigns files to the correct nested workspace root and waits for scans to finish before returning results.

## 0.1.3

### Added
- Root `CHANGELOG.md` for Marketplace-visible release notes.
- npm publish helper scripts for patch, minor, and major extension releases.

### Changed
- README now documents installation from the Visual Studio Marketplace instead of local `.vsix` installation.
- README usage guide is now focused on end users, with extension development steps kept in a separate section.
- README now documents folder-level suite actions in the TestNG Runner view.

### Fixed
- Cleaned up duplicated README content in the development section.

## 0.1.2

### Added
- Empty-state message in the TestNG Runner view when no folder is open in VS Code.
- Folder and subfolder actions in the TestNG Runner view now support running and debugging all TestNG suites under that node.

### Changed
- Folder actions are now functional instead of showing non-working hover icons for directories that contain TestNG suites.

### Fixed
- Folder `Stop` now stops all running suites under that folder, and folder `Open Log` now lets users choose a suite log to open.
- Folder-level batch run/debug resolves test category selection once for the whole batch instead of prompting once per suite.

## 0.1.1

### Added
- Initial suite discovery, run/stop, run-all, per-suite logs, settings panel, test category support, and debug support.

### Changed
- Debug run now waits for debugger readiness before attach, to improve reliability.

### Fixed
- Reduced debug attach handshake timeout issues by delaying attach until JDWP is available.
- Added a debug-port-in-use check before starting debug mode.
