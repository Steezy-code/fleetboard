// Loaded by Electron before the app (harness.ts): somebody has just touched this computer, whoever is really there.
require('electron').powerMonitor.getSystemIdleTime = () => 0
