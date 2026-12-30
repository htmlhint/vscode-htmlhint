import * as path from "path";
import * as vscode from "vscode";
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  TransportKind,
  Diagnostic as LSPDiagnostic,
  CodeAction as LSPCodeAction,
} from "vscode-languageclient/node";
import { createHtmlHintConfig } from "./commands";

let client: LanguageClient;
let outputChannel: vscode.OutputChannel;

export function activate(context: vscode.ExtensionContext) {
  // Create output channel for logging
  outputChannel = vscode.window.createOutputChannel("HTMLHint Extension");
  context.subscriptions.push(outputChannel);

  // Register the create config command
  const createConfigCommand = vscode.commands.registerCommand(
    "htmlhint.createConfig",
    createHtmlHintConfig,
  );
  context.subscriptions.push(createConfigCommand);

  // We need to go one level up since an extension compile the js code into
  // the output folder.
  const serverModulePath = path.join(__dirname, "..", "server", "server.js");
  const debugOptions = {
    execArgv: ["--nolazy", "--inspect=6010"],
    cwd: process.cwd(),
  };
  const serverOptions: ServerOptions = {
    run: { module: serverModulePath, transport: TransportKind.ipc },
    debug: {
      module: serverModulePath,
      transport: TransportKind.ipc,
      options: debugOptions,
    },
  };

  // Get file types to lint from user settings
  const config = vscode.workspace.getConfiguration("htmlhint");
  const languages: string[] = config.get("documentSelector") || ["html", "htm"];
  const documentSelector = languages.map((language) => ({
    language,
    scheme: "file",
  }));

  // Set options
  const clientOptions: LanguageClientOptions = {
    documentSelector,
    diagnosticCollectionName: "htmlhint",
    synchronize: {
      configurationSection: "htmlhint",
      fileEvents: [
        vscode.workspace.createFileSystemWatcher("**/.htmlhintrc"),
        vscode.workspace.createFileSystemWatcher("**/.htmlhintrc.json"),
        vscode.workspace.createFileSystemWatcher("**/.gitignore"),
      ],
    },
    middleware: {
      handleDiagnostics: (uri, diagnostics, next) => {
        const enhancedDiagnostics = diagnostics.map((diagnostic) => {
          const lspDiagnostic = diagnostic as unknown as LSPDiagnostic;
          if (lspDiagnostic.data?.href) {
            const vscodeDiagnostic = new vscode.Diagnostic(
              diagnostic.range,
              diagnostic.message,
              diagnostic.severity,
            );
            if (diagnostic.source) {
              vscodeDiagnostic.source = diagnostic.source;
            }
            vscodeDiagnostic.code = {
              value: diagnostic.code as string,
              target: vscode.Uri.parse(lspDiagnostic.data.href),
            };
            // Preserve the original data for autofix
            (vscodeDiagnostic as any).data = lspDiagnostic.data;
            return vscodeDiagnostic;
          }
          return diagnostic;
        });
        return next(uri, enhancedDiagnostics);
      },
    },
  };

  // Create the language client; it is started once a document it lints is open
  client = new LanguageClient(
    "HTMLHint",
    "HTMLHint",
    serverOptions,
    clientOptions,
  );

  // Register code action provider
  const codeActionProvider = vscode.languages.registerCodeActionsProvider(
    documentSelector,
    {
      provideCodeActions: async (
        document,
        range,
        context,
        token,
      ): Promise<vscode.CodeAction[]> => {
        try {
          outputChannel.appendLine(
            `[DEBUG] Code action requested for ${document.uri}`,
          );
          outputChannel.appendLine(`[DEBUG] Range: ${JSON.stringify(range)}`);
          outputChannel.appendLine(
            `[DEBUG] Context diagnostics: ${JSON.stringify(context.diagnostics)}`,
          );

          if (!client.isRunning()) {
            return [];
          }

          // Only handle HTMLHint diagnostics; others (e.g. from other extensions)
          // lack the expected code shape and would break the conversion below
          const htmlhintDiagnostics = context.diagnostics.filter(
            (d) =>
              d.source === "htmlhint" &&
              typeof d.code === "object" &&
              d.code !== null,
          );
          if (htmlhintDiagnostics.length === 0) {
            return [];
          }

          // Convert VS Code diagnostics to LSP diagnostics
          const lspDiagnostics = htmlhintDiagnostics.map((d) => {
            const code = d.code as { value: string; target: vscode.Uri };
            const data = (d as any).data || {
              ruleId: code.value,
              href: code.target.toString(),
              line: d.range.start.line + 1, // Convert 0-based to 1-based line numbers
              col: d.range.start.character + 1, // Convert 0-based to 1-based column numbers
              raw: d.message.split(" ")[0], // Extract the raw element from the message
            };
            return {
              // vscode.Range serializes to [start, end]; the server expects an LSP range
              range: client.code2ProtocolConverter.asRange(d.range),
              message: d.message,
              severity: d.severity,
              source: d.source,
              code: code.value,
              data: data,
            };
          });

          outputChannel.appendLine(
            `[DEBUG] Converted diagnostics: ${JSON.stringify(lspDiagnostics)}`,
          );

          // Request code actions from the server
          const lspCodeActions = await client.sendRequest<LSPCodeAction[]>(
            "textDocument/codeAction",
            {
              textDocument: { uri: document.uri.toString() },
              range: client.code2ProtocolConverter.asRange(range),
              context: {
                diagnostics: lspDiagnostics,
                only: context.only,
              },
            },
            token,
          );

          outputChannel.appendLine(
            `[DEBUG] Received ${lspCodeActions.length} code actions from server`,
          );
          outputChannel.appendLine(
            `[DEBUG] Code actions: ${JSON.stringify(lspCodeActions)}`,
          );

          // Convert LSP CodeActions to VS Code CodeActions
          const actions = lspCodeActions.map((lspAction) => {
            outputChannel.appendLine(
              `[DEBUG] Converting code action: ${JSON.stringify(lspAction)}`,
            );

            const action = new vscode.CodeAction(
              lspAction.title,
              vscode.CodeActionKind.QuickFix,
            );

            if (lspAction.edit?.changes) {
              action.edit = new vscode.WorkspaceEdit();
              for (const [uri, edits] of Object.entries(
                lspAction.edit.changes,
              )) {
                for (const edit of edits) {
                  outputChannel.appendLine(
                    `[DEBUG] Adding edit: ${JSON.stringify(edit)}`,
                  );
                  action.edit.replace(
                    vscode.Uri.parse(uri),
                    new vscode.Range(
                      edit.range.start.line,
                      edit.range.start.character,
                      edit.range.end.line,
                      edit.range.end.character,
                    ),
                    edit.newText,
                  );
                }
              }
            }

            if (lspAction.isPreferred) {
              action.isPreferred = true;
            }

            return action;
          });

          outputChannel.appendLine(
            `[DEBUG] Converted ${actions.length} code actions`,
          );
          return actions;
        } catch (error) {
          outputChannel.appendLine(`Error providing code actions: ${error}`);
          return [];
        }
      },
    },
    {
      providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
    },
  );

  context.subscriptions.push(codeActionProvider);

  context.subscriptions.push(client);

  // The extension also activates on startup so that languages added with
  // htmlhint.documentSelector are linted, but the server is only started once
  // a document it lints is open
  const isLinted = (document: vscode.TextDocument) =>
    document.uri.scheme === "file" && languages.includes(document.languageId);
  if (vscode.workspace.textDocuments.some(isLinted)) {
    client.start();
  } else {
    const openListener = vscode.workspace.onDidOpenTextDocument((document) => {
      if (isLinted(document)) {
        openListener.dispose();
        client.start();
      }
    });
    context.subscriptions.push(openListener);
  }

  // The document selector can't be changed while the client runs
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (event.affectsConfiguration("htmlhint.documentSelector")) {
        const reload = await vscode.window.showInformationMessage(
          "Reload the window to apply the new htmlhint.documentSelector setting.",
          "Reload Window",
        );
        if (reload === "Reload Window") {
          vscode.commands.executeCommand("workbench.action.reloadWindow");
        }
      }
    }),
  );
}

export async function deactivate(): Promise<void> {
  if (!client) {
    return;
  }
  return client.stop();
}
