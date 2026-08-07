0=${(%):-%x}

# Put the module's bin/ on PATH so its scripts (e.g. opencode-ls) are
# runnable by name. Idempotent.
_zo_bin="${0:A:h}/bin"
[[ ":$PATH:" != *":$_zo_bin:"* ]] && export PATH="$_zo_bin:$PATH"
unset _zo_bin

# framing by-way-of zim-mise, passing in directory holding the script
(( ${+commands[opencode]} )) && [[ -x ${commands[opencode]} ]] && () {
  local command=${commands[opencode]}

  # Publish only complete V2 output; retry empty caches left by older versions.
  local compfile=$1/functions/_opencode
  if [[ ! -s $compfile || $compfile -ot $command ]]; then
    command mkdir -p -- "${compfile:h}" || return
    local tempfile
    tempfile=$(command mktemp "${compfile}.XXXXXX") || return
    {
      if "$command" --completions zsh >| "$tempfile" &&
          [[ -s $tempfile && ! -d $compfile ]] &&
          command mv -f -- "$tempfile" "$compfile"; then
        print -u2 -PR "* Detected a new version of 'opencode'. Regenerated completions."
      else
        return 1
      fi
    } always {
      command rm -f -- "$tempfile"
    }
  fi
} ${0:h}
