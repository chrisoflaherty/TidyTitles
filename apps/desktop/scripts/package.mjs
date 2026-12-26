// Set this before loading the CLI, including when npm runs under cmd.exe.
process.env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
await import("electron-builder/cli.js");
