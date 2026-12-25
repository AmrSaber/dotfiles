# === PATH updates ===
# Enable path (the array) dedup
typeset -U path

path=($path "$HOME"/go/bin)                 # Go bin
path=($path "$HOME"/.cargo/bin)             # Cargo bin
path=($path "$HOME"/.local/bin "$HOME"/bin) # Local bin

# === Exports ===
DEVICE_NAME="$(hostname)"
export DEVICE_NAME

BREW_PREFIX="$(brew --prefix 2>/dev/null || echo "/home/linuxbrew/.linuxbrew")"
export BREW_PREFIX

export EDITOR="nvim"
export SUDO_EDITOR="$BREW_PREFIX/bin/nvim"

export NOTES_DIR="$HOME/notes"

# === Aliases ===
# Renames
alias cat="bat --plain"
alias opencode="$BREW_PREFIX/bin/opencode"

# Short-cuts
alias dc="docker compose"
alias ff="fastfetch"

# Bookmarks
alias jp="jumper"
alias jd="jump" # Jump [to] directory

# Python
alias python="python3"
alias pip="pip3"
alias py-env="python -m venv .venv"
alias py-activate="source .venv/bin/activate"
alias py-deactivate="deactivate"

# Utils
alias dotenv='export $(cat .evn | xargs)'                                   # Parse and set .env file
alias scripts='jq ".scripts" package.json'                                  # Print "scripts" section from package.json
alias jr='cd $(git rev-parse --show-toplevel)'                              # Jump to repo root
command -v open &>/dev/null || alias open='xdg-open'                        # Open file with default app
alias vz="nvim ~/.zshrc ~/.zsh_local ~/.config/starship.toml && omz reload" # Edit shell config

# === Functions ===
# Start zellij session if not already inside one
zd() {
  # Zellij needs a terminal, and services load this file without one
  [[ -t 0 ]] || return

  # Set quiet variable if '-q' flag is sent
  [[ " $* " == *" -q "* ]] && local quiet=1

  local list
  list=$(zellij ls 2>/dev/null)

  if [ -z "$list" ] || echo "$list" | grep -ivq 'current'; then
    zellij a -c "$DEVICE_NAME"
  elif [ -z "$quiet" ]; then
    coloured 3 "Already inside zellij!" >/dev/stderr
  fi
}

# Blocks until given task is completed
wait-for() {
  local task=$1

  if ! pgrep -f "$task" >/dev/null; then
    coloured 3 "Task '$task' is not running"
    return 1
  fi

  while pgrep -f "$task" >/dev/null; do
    sleep 1s
  done
}

# Silently runs command
silent() { "$@" &>/dev/null; }

# Fails if given command does not exist
exists() {
  command -v "$1" &>/dev/null
  return "$?"
}

# Ask opencode for a commit message, then use it to commit
auto-commit() {
  local context="${*}"

  local repo_root
  repo_root=$(git rev-parse --show-toplevel) || return 1

  (cd "$repo_root" && git add .)
  if git -C "$repo_root" diff --cached --quiet; then
    coloured 3 "Nothing to commit"
    return 0
  fi

  local write_file
  write_file="$(mktemp --tmpdir=/tmp "$(basename "$repo_root")-XXX")"

  trap 'rm -f $write_file' EXIT

  local prompt
  prompt="You are an automated git commit agent. Your ONLY job is to write a concise commit message — nothing else, no questions.
  Follow Conventional Commit specs as much as possible.

Steps:
1. Run: git status and git diff --cached to understand what was staged.
2. Write a concise commit message to $write_file
4. Exit immediately."

  if [[ -n "$context" ]]; then
    prompt+="\n\n User context for guidance: $context"
  fi

  # Naming the session upfront lets us delete it afterwards
  local session_id="ses_autocommit_$(date +%s)_$RANDOM"

  local agent_output
  if [[ -n "$OC_FAST_MODEL" ]]; then
    agent_output="$(opencode run "$prompt" -s "$session_id" -m "$OC_FAST_MODEL" 2>&1)"
  else
    agent_output="$(opencode run "$prompt" -s "$session_id" 2>&1)"
  fi

  local commit_message
  commit_message="$(cat "$write_file")"

  if [[ -z "$commit_message" ]]; then
    coloured 1 "No commit message found" >&2
    printf "\nagent output:\n%s\n" "$agent_output" >&2
    return 1
  fi

  # Failed runs keep their session for debugging
  opencode session delete "$session_id" >/dev/null

  printf "%s\n\n" "$commit_message"

  (cd "$repo_root" && git commit -m "$commit_message")
}

# Auto-commit then `git push`
auto-publish() { auto-commit "$@" && git push; }

# Remove anything that comes after file end
self-cleanup() {
  file_name="$(readlink -f "$HOME/.zshrc")"

  # Find the last occurrence of "# === End ==="
  last_line=$(grep -n "# === End ===" "$file_name" | tail -1 | cut -d ":" -f 1)

  # Check if there's content after the marker
  if [ "$(wc -l <"$file_name")" -gt "$last_line" ]; then
    coloured 3 "[.zshrc self-cleanup] Removing appended content:"

    # Print everything after the last occurrence
    tail -n +$((last_line + 1)) "$file_name"

    # Update self to remove everything that was printed
    temp_file=$(mktemp)
    trap 'rm -f $temp_file' EXIT # Always remove file on exit

    head -n "$last_line" "$file_name" >"$temp_file"
    chmod --reference="$file_name" "$temp_file"
    mv "$temp_file" "$file_name"

    echo
    coloured 3 "[.zshrc self-cleanup] Reloading zsh..."
    omz reload
  fi
}

# Preview all ANSI colours
# Use -a or --all to display all colours
colours() {
  # Starting from colour 22, colours cluster into groups of 6
  # There are 234 colours, leading to 39 groups of 6
  # If we want each column to contain 5 groups, then we will have 8 columns
  #
  # Each entry takes 10 characters, adding 2 spaces gives 12 characters
  # 12 (column size) * 8 (number of columns) = 96
  # So width tries to be 96 unless it's larger than current window width

  # Output width cannot exceed window width
  WIDTH=96
  ((WIDTH > COLUMNS)) && WIDTH="$COLUMNS"

  # Clear colors before exit
  trap 'tput sgr0' EXIT

  (
    for i in {0..21}; do
      tput setaf "$i"
      echo "Colour $i"
    done
  ) | column --output-width "$WIDTH" --use-spaces 2

  # Stop here if none of ('-a', '--all') flags are set
  [[ " $* " != *" -a "* && " $* " != *" --all "* ]] && return

  echo

  (
    for i in {22..255}; do
      tput setaf "$i"
      echo "Colour $i"
    done
  ) | column --output-width "$WIDTH" --use-spaces 2
}

# Print text in give colour
coloured() {
  if (($# < 2)); then
    echo "Usage: coloured <colour> <text...>" >&2
    return 1
  fi

  colour="$1"
  shift
  text="$*"

  tput setaf "$colour"
  echo "$text"
  tput sgr0
}

notes() {
  mkdir -p "$NOTES_DIR"
  (cd "$NOTES_DIR" && nvim)
}

# Create a temp directory and move to it
jump-temp() {
  local dir_name

  if (($# == 0)); then
    dir_name="$(mktemp --tmpdir=/tmp --directory)"
  elif (($# == 1)); then
    dir_name="$(mktemp --tmpdir=/tmp --directory "$1"-XXXXX)"
  else
    echo "Usage: jt [dir-name]" >&2
    return 1
  fi

  cd "$dir_name" || exit 1
}
alias jt="jump-temp"

# Fuzzy-find jumper mark, then jump to it
jump-find() {
  mark="$(
    jumper ls -o json |
      jq -r '.[] | "\(.title) \(.path)"' |
      column -t -s ' ' |
      fzf |
      cut -d ' ' -f 1
  )"

  [[ -n "$mark" ]] && jump "$mark"
}
alias jf="jump-find"

# Copy stdin (or args) to system clipboard via OSC 52
copy() {
  local data
  if [ -t 0 ]; then data="$*"; else data="$(cat)"; fi
  printf '\033]52;c;%s\a' "$(printf '%s' "$data" | base64 | tr -d '\n')" >/dev/tty
}

# Find and edit mise config files
mise-edit() {
  current_dir="$(pwd | xargs realpath)"

  matches=()
  for config_path in $(mise config --json | jq -r '.[].path'); do
    config_dir="$(realpath "${config_path%/*}")"
    [[ "$current_dir" == "$config_dir"* ]] && matches+=("$config_path")
  done

  # Reverse the array
  # bash variation: readarray -t matches < <(printf '%s\n' "${matches[@]}" | tac)
  matches=("${(@Oa)matches}")

  nvim "${matches[@]}"
}

# === Setup ===
# Setup zsh auto completion
autoload -Uz compinit && compinit

# Perserve auto-completion for passed commands
compdef _precommand silent

if [[ -d $BREW_PREFIX ]]; then
  # Increase open files limit for brew updates
  ulimit -n 4096

  exists brew || eval "$("$BREW_PREFIX"/bin/brew shellenv)" # Activate homebrew
  eval "$(mise activate zsh)"

  # Commands init
  eval "$(jumper init zsh)"
else
  coloured 1 "Brew not found!" >&2
fi

# Setup auto-completion for commands
completion_commands=(mise kv gum bin random)
for cmd in "${completion_commands[@]}"; do
  exists "$cmd" && eval "$("$cmd" completion zsh)"
done

# Special case
exists just && eval "$(just --completions zsh)"
[[ -f "$BREW_PREFIX"/bin/opencode ]] && eval "$(opencode --completions zsh)"

# Load local config if present
[[ -f ~/.zsh_local ]] && source "$HOME/.zsh_local"

# === Oh-My-Zsh Setup ===
# Path to oh-my-zsh installation
export ZSH="$HOME/.oh-my-zsh"

plugins=(docker starship fzf git golang node bun python)

# Source oh-my-zsh
source "$ZSH/oh-my-zsh.sh"

# === Post-Setup ===

# Needs to be here lest it is overridden by oh-my-zsh
if exists eza; then
  alias ls="eza --icons=always --group-directories-first"
  alias la="ls -a"
  alias ll="la -lh --git"
  alias l="ll --git-ignore"
  alias lt="l --tree"
  alias llt="ll --tree"
fi

# Re-source ghostty integration after oh-my-zsh, which clobbers it on reload
if [[ -n $GHOSTTY_RESOURCES_DIR ]]; then
  builtin source "$GHOSTTY_RESOURCES_DIR/shell-integration/zsh/ghostty-integration"
fi

# === Hooks ===
export HERE
_set_here() { HERE="$(basename "$(pwd)")"; }
_set_here # Initialise

chpwd_functions+=(_set_here)

self-cleanup

# === End ===
