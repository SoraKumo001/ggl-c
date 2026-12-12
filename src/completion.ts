const TOP_COMMANDS = [
  "auth",
  "bq",
  "cache",
  "cli",
  "completion",
  "doctor",
  "fb",
  "gcs",
  "init",
  "mcp",
  "open",
  "raw",
  "schema",
  "secret",
  "services",
  "skills",
  "version",
  "ws",
];

const SUBCOMMANDS: Record<string, string[]> = {
  auth: ["setup", "login", "service-account", "use", "list", "bundles", "status", "logout"],
  bq: ["query", "datasets", "tables", "schema"],
  cache: ["clear"],
  cli: ["search", "index"],
  completion: ["bash", "zsh", "fish", "powershell"],
  fb: ["firestore", "fcm"],
  gcs: ["ls", "cp", "rm", "cat", "stat", "mb", "rb", "sign-url"],
  open: [
    "oauth",
    "oauth-personal",
    "oauth-clients",
    "credentials",
    "library",
    "iam",
    "serviceaccounts",
    "billing",
    "firebase",
    "dashboard",
  ],
  secret: ["get", "set", "list", "versions", "delete"],
  services: ["list"],
  skills: ["install"],
  ws: ["gmail", "drive", "sheets", "calendar"],
};

const GLOBAL_FLAGS = [
  "--format",
  "--dry-run",
  "--project",
  "--location",
  "--zone",
  "--env",
  "--profile",
  "--impersonate-service-account",
  "--fields",
  "--max-bytes",
  "--quota-project",
  "--no-quota-project",
  "--wait",
  "--timeout",
  "--http-timeout",
  "--page-all",
  "--help",
  "--version",
];

export type CompletionShell = "bash" | "zsh" | "fish" | "powershell";

export function generateCompletion(shell: string): string {
  const top = TOP_COMMANDS.join(" ");
  const flags = GLOBAL_FLAGS.join(" ");

  if (shell === "bash") {
    const cases = Object.entries(SUBCOMMANDS)
      .map(
        ([cmd, subs]) =>
          `      ${cmd}) COMPREPLY=( $(compgen -W "${subs.join(" ")}" -- "$cur") ); return 0 ;;`,
      )
      .join("\n");
    return `# ggl-c bash completion
_ggl_c_completions() {
  local cur prev cmd
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  cmd="\${COMP_WORDS[1]}"

  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "${flags}" -- "$cur") )
    return 0
  fi

  if [[ $COMP_CWORD -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "${top}" -- "$cur") )
    return 0
  fi

  if [[ $COMP_CWORD -eq 2 ]]; then
    case "$cmd" in
${cases}
    esac
  fi
}
complete -F _ggl_c_completions ggl-c
`;
  }

  if (shell === "zsh") {
    const cases = Object.entries(SUBCOMMANDS)
      .map(([cmd, subs]) => `        ${cmd}) compadd -- ${subs.join(" ")} ;;`)
      .join("\n");
    return `#compdef ggl-c
_ggl_c() {
  local -a top_cmds global_flags
  top_cmds=(${top})
  global_flags=(${flags})

  if [[ $PREFIX == -* ]]; then
    compadd -- $global_flags
    return
  fi

  if (( CURRENT == 2 )); then
    compadd -- $top_cmds
  elif (( CURRENT == 3 )); then
    case "$words[2]" in
${cases}
    esac
  fi
}
compdef _ggl_c ggl-c
`;
  }

  if (shell === "fish") {
    const lines = [
      "# ggl-c fish completion",
      `complete -c ggl-c -n "__fish_use_subcommand" -a "${top}"`,
      ...Object.entries(SUBCOMMANDS).map(
        ([cmd, subs]) =>
          `complete -c ggl-c -n "__fish_seen_subcommand_from ${cmd}" -a "${subs.join(" ")}"`,
      ),
      ...GLOBAL_FLAGS.map((f) => `complete -c ggl-c -l "${f.slice(2)}"`),
    ];
    return `${lines.join("\n")}\n`;
  }

  if (shell === "powershell") {
    const subMap = Object.entries(SUBCOMMANDS)
      .map(([cmd, subs]) => `    "${cmd}" = @(${subs.map((s) => `"${s}"`).join(", ")})`)
      .join("\n");
    return `# ggl-c PowerShell completion
Register-ArgumentCompleter -Native -CommandName ggl-c -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $tokens = $commandAst.CommandElements | ForEach-Object { $_.Extent.Text }
  $top = @(${TOP_COMMANDS.map((c) => `"${c}"`).join(", ")})
  $flags = @(${GLOBAL_FLAGS.map((f) => `"${f}"`).join(", ")})
  $subs = @{
${subMap}
  }
  if ($wordToComplete -like "-*") {
    $flags | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
      [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterName', $_)
    }
    return
  }
  if ($tokens.Count -le 2) {
    $top | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
      [System.Management.Automation.CompletionResult]::new($_, $_, 'Command', $_)
    }
    return
  }
  $cmd = $tokens[1]
  if ($subs.ContainsKey($cmd)) {
    $subs[$cmd] | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
      [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
    }
  }
}
`;
  }

  throw new Error(`Unsupported shell "${shell}". Use: bash, zsh, fish, powershell`);
}
