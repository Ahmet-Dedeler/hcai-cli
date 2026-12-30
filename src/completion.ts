import type { Command } from "commander";

// Only include identifiers declared by the CLI. Never fetch model lists or
// interpolate arguments, local configuration or environment values into scripts.
function words(names: string[]): string {
  return names.map((name) => {
    if (!/^[~a-zA-Z0-9._/-]+$/.test(name)) throw new Error("Invalid completion name");
    return `'${name}'`;
  }).join(" ");
}

export function completionScript(program: Command, shell: "bash" | "zsh"): string {
  const commands = program.commands.map((command) => command.name());
  const models = new Set<string>();
  const groups: string[] = [];
  for (const command of program.commands) {
    if (command.commands.length) {
      const names = command.commands.map((child) => child.name());
      groups.push(`    2:${words([command.name()])}:*) choices=(${words(names)}) ;;`);
    }
    for (const item of [command, ...command.commands]) {
      const model = item.options.find((option) => option.long === "--model")?.defaultValue;
      if (typeof model === "string") models.add(model);
    }
  }

  const bash = shell === "bash";
  return `_hcai() {
  local -a choices
  ${bash
    ? 'local pos=$COMP_CWORD first="${COMP_WORDS[1]}" prev="${COMP_WORDS[COMP_CWORD-1]}"'
    : 'local pos=$((CURRENT-1)) first="${words[2]}" prev="${words[CURRENT-1]}"'}
  case "$pos:$first:$prev" in
    1:*) choices=(${words(commands)}) ;;
    2:completion:*) choices=(bash zsh) ;;
${groups.join("\n")}
    *:*:-m|*:*:--model|3:models:info) choices=(${words([...models])}) ;;
    *) return 1 ;;
  esac
${bash ? `  local choice
  COMPREPLY=()
  for choice in "\${choices[@]}"; do
    if [[ $choice == "\${COMP_WORDS[COMP_CWORD]}"* ]]; then
      COMPREPLY+=("$choice")
    fi
  done
}
complete -o default -F _hcai hcai` : `  compadd -- "\${choices[@]}"
}
compdef _hcai hcai`}
`;
}
