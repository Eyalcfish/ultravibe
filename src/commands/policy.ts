import { BridgeError } from "../types/public-api.js";

type Policy = (args: string[]) => void;

const alwaysReadOnly: Policy = () => undefined;

const policies: Record<string, Policy> = {
  cat: alwaysReadOnly,
  cd: alwaysReadOnly,
  cut: alwaysReadOnly,
  df: alwaysReadOnly,
  diff: alwaysReadOnly,
  du: alwaysReadOnly,
  echo: alwaysReadOnly,
  false: alwaysReadOnly,
  file: (args) => rejectFlags(args, "file", ["-C", "--compile"]),
  grep: alwaysReadOnly,
  head: alwaysReadOnly,
  ls: alwaysReadOnly,
  printf: alwaysReadOnly,
  pwd: alwaysReadOnly,
  stat: alwaysReadOnly,
  tail: alwaysReadOnly,
  true: alwaysReadOnly,
  wc: alwaysReadOnly,
  which: alwaysReadOnly,
  whoami: alwaysReadOnly,
  date: (args) => rejectUnless(args.every((arg) => arg === "-u" || arg.startsWith("+")), "date", "only no arguments, -u, and +FORMAT are allowed"),
  find: (args) => rejectFlags(args, "find", ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"]),
  rg: (args) => rejectFlags(args, "rg", ["--pre", "--pre-glob", "--hostname-bin"]),
  sed: validateSed,
  sort: (args) => rejectFlags(args, "sort", ["-o", "--output", "--compress-program", "-T", "--temporary-directory"]),
  uniq: (args) => rejectUnless(args.every((arg) => arg.startsWith("-")), "uniq", "option-only pipeline use; positional output files are not allowed"),
  git: validateGit,
  go: validateGo,
  npm: validateNpm,
};

export function validateCommandPolicy(command: string, args: string[]): void {
  const policy = policies[command];
  if (!policy) {
    throw new BridgeError("command_policy_missing", `No safe argument policy is defined for allowlisted command: ${command}`, { command });
  }
  policy(args);
}

function validateGit(args: string[]): void {
  const subcommand = args[0];
  const readOnly = new Set(["version", "status", "diff", "log", "show", "rev-parse", "rev-list", "ls-files", "ls-tree", "cat-file", "show-ref", "describe"]);
  if (subcommand === "branch") {
    rejectUnless(args.length === 2 && args[1] === "--show-current", "git", "only 'git branch --show-current' is allowed");
    return;
  }
  if (subcommand === "worktree") {
    rejectUnless(args[1] === "list", "git", "only 'git worktree list' is allowed");
    return;
  }
  rejectUnless(Boolean(subcommand && readOnly.has(subcommand)), "git", `read-only subcommands are: ${[...readOnly].join(", ")}, branch --show-current, worktree list`);
  rejectFlags(args, "git", ["--ext-diff", "--textconv", "--filters", "-o", "--output"]);
}

function validateSed(args: string[]): void {
  rejectFlags(args, "sed", ["-i", "--in-place", "-f", "--file"]);
  const scripts: string[] = [];
  let explicitExpressions = false;
  let implicitExpression = false;
  let optionsEnded = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (!optionsEnded && (argument === "-e" || argument === "--expression")) {
      const expression = args[index + 1];
      rejectUnless(expression !== undefined, "sed", `${argument} must be followed by an expression`);
      scripts.push(expression);
      explicitExpressions = true;
      index += 1;
      continue;
    }
    if (!optionsEnded && argument.startsWith("--expression=")) {
      scripts.push(argument.slice("--expression=".length));
      explicitExpressions = true;
      continue;
    }
    if (!optionsEnded && argument.startsWith("-e") && argument.length > 2) {
      scripts.push(argument.slice(2));
      explicitExpressions = true;
      continue;
    }
    if (!optionsEnded && /^-[nEr]+$/.test(argument)) continue;
    if (!optionsEnded && argument === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && argument.startsWith("-")) {
      rejectUnless(false, "sed", `unsupported option ${argument}`);
    }
    if (!explicitExpressions && !implicitExpression) {
      scripts.push(argument);
      implicitExpression = true;
    }
  }
  rejectUnless(
    scripts.length > 0 && scripts.every(isSafeSedScript),
    "sed",
    "print expressions such as '1p' or substitutions without e/w flags",
  );
}

function isSafeSedScript(script: string): boolean {
  if (/^(?:\d+(?:,\d+|,\$)?|\/.+\/)?p$/.test(script)) return true;
  if (!script.startsWith("s") || script.length < 4) return false;
  const delimiter = script[1];
  if (/\w|\s|\\/.test(delimiter)) return false;
  let delimiters = 0;
  for (let index = 2; index < script.length; index += 1) {
    if (script[index] === "\\") {
      index += 1;
    } else if (script[index] === delimiter) {
      delimiters += 1;
      if (delimiters === 2) return /^[gIp0-9]*$/.test(script.slice(index + 1));
    }
  }
  return false;
}

function validateGo(args: string[]): void {
  const subcommand = args[0];
  rejectUnless(subcommand === "version" || subcommand === "help" || subcommand === "env" || subcommand === "list", "go", "only version, help, env, and list are allowed");
  if (subcommand === "env") rejectFlags(args, "go env", ["-w", "-u"]);
  if (subcommand === "list") {
    rejectFlags(args, "go list", ["-mod", "-modfile", "-toolexec", "-exec", "-overlay"]);
  }
}

function validateNpm(args: string[]): void {
  if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) return;
  const subcommand = args[0];
  rejectUnless(subcommand === "list" || subcommand === "ls" || subcommand === "view", "npm", "only --version, list/ls, and view are allowed");
  if (subcommand === "view") {
    rejectUnless(
      args.slice(1).filter((argument) => argument.startsWith("-")).every((argument) => argument === "--json"),
      "npm view",
      "package metadata with the optional --json output flag; registry and configuration overrides are not allowed",
    );
    const packageSpec = args.slice(1).find((argument) => !argument.startsWith("-"));
    if (packageSpec) {
      rejectUnless(
        !packageSpec.includes("://")
          && !/^(?:git\+|file:|[./]|~)/i.test(packageSpec),
        "npm view",
        "registry package names and versions, not URL, Git, or file package specifications",
      );
    }
    return;
  }
  const listFlags = new Set([
    "--all", "--json", "--long", "--parseable", "--global", "--link", "--package-lock-only", "--workspaces",
    "--production", "--dev", "-a", "-j", "-l", "-p", "-g",
  ]);
  rejectUnless(
    args.slice(1).filter((argument) => argument.startsWith("-")).every((argument) => listFlags.has(argument)
      || /^--depth=\d+$/.test(argument)
      || /^--(?:omit|include)=(?:prod|dev|optional|peer)$/.test(argument)
      || /^--workspace=[A-Za-z0-9@._/-]+$/.test(argument)),
    "npm list",
    "dependency inspection flags such as --json, --depth=N, --all, --global, --omit=TYPE, and --workspace=NAME",
  );
}

function rejectFlags(args: string[], command: string, blocked: string[]): void {
  const argument = args.find((arg) => blocked.some((flag) => arg === flag || arg.startsWith(`${flag}=`) || (flag.length === 2 && arg.startsWith(flag) && arg.length > 2)));
  if (argument) {
    throw new BridgeError("command_argument_not_allowed", `Unsafe ${command} argument is not allowed: ${argument}`, { command, argument, blocked });
  }
}

function rejectUnless(condition: boolean, command: string, policy: string): void {
  if (!condition) throw new BridgeError("command_argument_not_allowed", `Unsafe or unsupported ${command} arguments. This inspection tool permits ${policy}.`, { command, policy });
}
