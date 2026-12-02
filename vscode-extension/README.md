# TestNG Runner VS Code Extension

Run TestNG suites directly from VS Code with a dedicated sidebar.

## Project Source Code:

[GitHub Link](https://github.com/priyankt3i/testRunner)

## Interactive AI Documentation

[NotebookLM link](https://notebooklm.google.com/notebook/020a3e6a-ed2f-4563-8090-b7f049202241)

## Features
- Scan workspace for XML whose root element is `<suite>`, with or without the TestNG `DOCTYPE` declaration. The list refreshes automatically when suite files are added, changed, or removed.
- Run, debug, or stop suites from the sidebar. Hover actions adapt to state: **Run** / **Debug** when idle, **Stop** while running.
- Run or debug a suite from the editor title bar, the editor's right-click menu, or the Explorer's right-click menu (only shown on detected suite files).
- Pass / fail / stopped icons with the result, duration, and time of the last run.
- Run all suites, or all suites in a folder, with a summary at the end. **Stop** cancels the rest of the batch.
- Uses the project's Maven wrapper (`mvnw`) automatically when present.
- Stream Maven output to a dedicated Output channel per suite, plus a log file of the latest run.

## How To Use In VS Code
### 1) Install the extension
Install **TestNG Runner** from the Visual Studio Code Marketplace:
- In VS Code, open `Extensions`
- Search for `TestNG Runner`
- Select the extension published by **Kumar Priyank**
- Click `Install`

Marketplace page:
- https://marketplace.visualstudio.com/items?itemName=KumarPriyank.testng-runner-vscode

### 2) Open your Java/TestNG project
Open the project that contains:
- a `pom.xml`
- one or more TestNG suite XML files

The extension recognizes a suite by its root `<suite>` element. The TestNG `DOCTYPE` declaration is optional; when present, it can look like this:

```xml
<!DOCTYPE suite SYSTEM "https://testng.org/testng-1.0.dtd">
```

### 3) Open the TestNG Runner view
In the Activity Bar, click **TestNG Runner**.

The sidebar shows TestNG suite files grouped by workspace folder and directory (single-child folder chains such as `src/test/resources` are shown as one row). Each suite shows an icon for its last result (passed, failed, stopped) and when it last ran; hover a suite for details. Click a suite to open it.

### 4) Configure Java and Maven if needed
If your project has a Maven wrapper (`mvnw` / `mvnw.cmd` next to `pom.xml`), or `mvn` and `java` are already on your system `PATH`, you can skip this step.

Otherwise open VS Code settings and search for `TestNG Runner`, then set:
- `testngRunner.mavenHome`
- `testngRunner.javaHome`

Examples:
- `C:\Program Files\Apache\maven`
- `C:\Program Files\Java\jdk-17`

If Maven or Java cannot be found, a warning appears in the status bar; click it to open the settings. While suites are running, the status bar shows how many.

### 5) Run a suite
Use any of these entry points from the TestNG Runner view:
- Hover a suite and click the inline **Run Suite** icon
- Right-click a suite and choose **Run Suite**
- Click **Run All Suites** in the view title to run every discovered suite
- Open a suite XML file and use the run button in the editor title bar, or right-click in the editor or the Explorer and choose **Run Suite** / **Debug Suite**
- Run **TestNG Runner: Run Suite** from the Command Palette (uses the active editor's suite if there is one)

The extension finds the nearest `pom.xml` above the selected suite and runs Maven from that directory.

### 5b) Run every suite inside a folder
Folders and subfolders that contain detected TestNG suite XML files also support inline actions.

You can hover a folder in the TestNG Runner view and:
- click **Run Suite** to run every suite under that folder recursively
- click **Debug Suite** to debug every suite under that folder sequentially
- click **Stop Suite** to stop every running suite under that folder
- click **Open Suite Log** to choose and open one suite log from that folder

This makes it easier to run a logical group of suites without triggering the entire workspace.

### 6) Watch logs and output
Runtime output is written to:
- the shared **TestNG Runner** Output channel
- a suite-specific output channel
- a per-suite log file

To open the log file for a suite:
- Right-click the suite
- Select **Open Suite Log**

### 7) Stop a running suite
Click the inline **Stop Suite** icon for the running suite, or use the suite context menu. While anything is running, the view title shows **Stop All Suites**. Stopping a suite that is part of a folder or run-all batch also cancels the suites that have not started yet.

If you stop from a folder, the extension stops all running suites inside that folder tree.

### 8) Debug a suite with breakpoints
To debug instead of run:
- Click the inline **Debug Suite** icon
- Or right-click a suite and choose **Debug Suite**

The extension starts Surefire with JDWP enabled and tries to auto-attach the VS Code Java debugger on `testngRunner.debugPort` (default `5005`).

If you start debug from a folder, the extension debugs each suite in that folder one by one.
Use **Stop Suite** to stop the whole run. Ending the attached VS Code debug session also stops its associated TestNG run and cleans up the debug process when possible.

Debug prerequisite:
- Install **Debugger for Java** (included in **Extension Pack for Java**) by Microsoft. If it is missing, the extension offers to install it.

### 9) Use test category selection
The extension can detect TestNG groups from `@Test(groups = ...)` in Java files and pass the chosen one to Maven as `-D<property>=<group>`.

Relevant settings:
- `testngRunner.testCategoryMode = all` (default)
  Runs without passing a category.
- `testngRunner.testCategoryMode = prompt`
  Asks which group to run each time (with an **All tests** option). If no groups are detected, the suite runs without a category. Cancelling the prompt cancels the run.
- `testngRunner.testCategoryMode = value`
  Always uses the saved `testngRunner.testCategory`.
- `testngRunner.testCategoryProperty` (default `testCategory`)
  The system property name. Set it to `groups` to use Surefire's built-in TestNG group filtering instead of a custom framework property.

The quickest way to switch is **Select Test Category…** in the view's `…` menu: pick a group to always run it, or **All tests** to go back to running everything.

For folder-level run or debug actions, category selection is resolved once for the whole batch instead of prompting once per suite.

### 10) Control headless mode and extra Maven arguments
Use these settings when your test framework needs them:
- `testngRunner.headless`
  Passes `-Dheadless=true` or `-Dheadless=false`
- `testngRunner.mavenArgs`
  Appends extra Maven arguments such as `-Denv=qa`

## Troubleshooting
### No suites found
- Make sure your project has one or more TestNG XML files whose root element is `<suite>`.
- Click the refresh icon in the TestNG Runner sidebar.

### Maven not found
- Either install Maven and add to PATH
- Or set **Maven Home** in settings

### Java not found
- Either install JDK and set JAVA_HOME
- Or set **Java Home** in settings

### Maven or Java paths with spaces
Paths such as `C:\Program Files\Apache\maven` are supported in `testngRunner.mavenHome` and `testngRunner.javaHome`.

### Debug port 5005 is already in use
- Stop the active suite with **Stop Suite** or end its attached debug session, then retry.
- If another process owns the port, change `testngRunner.debugPort` in Settings.
- On Windows, find the listener with `netstat -ano | findstr :5005`, confirm the PID with `tasklist /FI "PID eq <PID>"`, then stop that process with `taskkill /F /PID <PID>` if it is safe to do so. Check that the `netstat` row is `LISTENING` before acting; other rows may not represent an active listener.

## Development
If you are working on the extension itself, use the steps below.
### Build and run the extension locally
```bash
cd vscode-extension
npm install
npm run compile
```

Press `F5` to launch an **Extension Development Host** window, then open a test workspace there and use the **TestNG Runner** view.

### Common commands
```bash
npm run compile
npm run watch
npm run package
```
Use `npm run watch` if you are actively changing the extension code.

### Tests
```bash
npm test                  # unit tests (fast, no Maven needed)
npm run test:integration  # runs real Maven/TestNG suites from test/fixtures/sample-project
npm run test:all          # both
```
Tests use Node's built-in test runner with a small mock of the VS Code API (`test/helpers/vscode-mock.js`), so they run without launching VS Code.
The integration tests need `mvn` and a JDK on `PATH` and are skipped otherwise; the first run downloads TestNG and Surefire from Maven Central.

## Where Are The Logs?
Each suite writes its latest run to its own log file (each run replaces the previous log).
The files are stored in VS Code's extension storage directory.
You can open them by right-clicking a suite and choosing **Open Suite Log**.

## Changelog
Release notes are maintained in [CHANGELOG.md](./CHANGELOG.md).

## Connect with me:

### Kumar Priyank
<p align="left">  
  <a href="https://x.com/Priyank_T3i" target="_blank">
  <img src=https://img.shields.io/badge/twitter-%2300acee.svg?&style=for-the-badge&logo=twitter&logoColor=white alt=twitter style="margin-bottom: 5px;" />
  </a>
  <a href="https://www.linkedin.com/in/priyankt3i" target="_blank">
  <img src=https://img.shields.io/badge/linkedin-%231E77B5.svg?&style=for-the-badge&logo=linkedin&logoColor=white alt=linkedin style="margin-bottom: 5px;" />
  </a>
  <a href="https://github.com/priyankt3i" target="_blank">
  <img src=https://img.shields.io/badge/github-%231E77B5.svg?&style=for-the-badge&logo=github&logoColor=white alt=github style="margin-bottom: 5px;" />
  </a> 
</p>
