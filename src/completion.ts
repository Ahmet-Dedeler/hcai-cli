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
      groups.push(`    :2:${words([command.name()])}:*) choices=(${words(names)}) ;;`);
    }
    for (const item of [command, ...command.commands]) {
      const model = item.options.find((option) => option.long === "--model")?.defaultValue;
      if (typeof model === "string") models.add(model);
    }
  }

  const valueOptions = program.options
    .filter((option) => option.required)
    .flatMap((option) => [option.short, option.long])
    .filter((flag): flag is string => !!flag);
  const bash = shell === "bash";
  return `_hcai() {
  local -a choices
  local pos=1 first="" second="" pending="" token
  for token in "${bash ? '${COMP_WORDS[@]:1:COMP_CWORD-1}' : '${words[@]:1:$((CURRENT-2))}'}"; do
    if [[ -n $pending ]]; then
      pending=""
      continue
    fi
    case "$token" in
      --) return 1 ;;
      -m|--model) pending=model ;;
      ${valueOptions.map((flag) => words([flag])).join("|")}) pending=value ;;
      -*) continue ;;
      *)
        if [[ $pos == 1 ]]; then first=$token; fi
        if [[ $pos == 2 ]]; then second=$token; fi
        pos=$((pos+1))
        ;;
    esac
  done
  case "$pending:$pos:$first:$second" in
    :1:*) choices=(${words(commands)}) ;;
    :2:completion:*) choices=(bash zsh) ;;
${groups.join("\n")}
    model:*|:3:models:info) choices=(${words([...models])}) ;;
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
