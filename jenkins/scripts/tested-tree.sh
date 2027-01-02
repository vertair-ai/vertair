#!/usr/bin/env bash
# Remembers which trees a pull request's build has tested, so that the build of
# `dev`, `beta` or `prod` that follows a squash merge does not test the same
# tree again (BF-058):
#
#   tested-tree.sh record <project> [<suite>...]
#   tested-tree.sh check <project> [<suite>...]
#   tested-tree.sh show <project>
#   tested-tree.sh passed <project> <branch> <commit>
#   tested-tree.sh last-passed <project> <branch>
#
# `record`, `check` and `show` run inside the project's checkout and read the id of `HEAD^{tree}`. A
# tree id names the content of every tracked file and nothing else, so a squash
# merge on an unchanged base, which gives exactly the tree of the pull request's
# merge commit, has the same id. Files the build left in the working tree do
# not change it.
#
# `record`: a pull request's build runs it after its Build stage passes, in the
# merge commit that the build checked out and tested. It writes one small file
# named after the tree id to
#
#   $JENKINS_HOME/vertair-tested-trees/<project>/
#
# and removes the records of that project, and its `passed-<branch>` files,
# that are older than 30 days. The record holds the lines `tree`, `commit` and
# `recorded`. With suite names, it also holds `suites <name> <name> ...`, the
# suites that passed. When a record of the same tree exists, its names stay and
# the new names follow, each once; `record` without names keeps them as well.
#
# `check`: the build of `dev`, `beta` or `prod` runs it once. It exits 0 and
# prints the tree id, and nothing else on stdout, when that tree is recorded
# for this project and the record is not older than 30 days. Any other exit
# means "test it": 1 when the tree is not recorded, 2 when the question could
# not be answered (no checkout, no $JENKINS_HOME, an unreadable directory, a bad
# argument). The build reads every failure as a reason to run its stages.
# With suite names, it succeeds only when the record's `suites` line holds every
# one of them; a record without that line, written before suites were named,
# fails every check with names.
#
# `show` prints the record that `check` would read, as stored, or exits 1.
#
# `passed`: a build of a branch that ended with success writes its commit to
# `passed-<branch>` in the same directory (a `/` in the branch written as `%2F`).
# `last-passed` prints that commit, or exits 1 when there is none or it is older
# than 30 days. These two need no checkout.
#
# The script connects to no server and publishes nothing.
#
# To turn this off, remove the `record` step from the Jenkinsfile and the
# directory $JENKINS_HOME/vertair-tested-trees: with no record, `check` never
# succeeds.
set -u
export LC_ALL=C GIT_TERMINAL_PROMPT=0

# 30 days, in minutes.
MAX_AGE_MINUTES=43200

fail() { printf 'tested-tree.sh: %s\n' "$*" >&2; exit 2; }

usage() {
  fail "usage: tested-tree.sh record|check <project> [<suite>...] | passed <project> <branch> <commit> | last-passed <project> <branch> | show <project>"
}

[[ $# -ge 2 ]] || usage
command=$1 project=$2
shift 2

# A project name is one path component.
[[ $project =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || fail "not a project name: '$project'"
[[ -n ${JENKINS_HOME:-} ]] || fail "JENKINS_HOME is not set"

dir="$JENKINS_HOME/vertair-tested-trees/$project"

# The file of a branch's last passed build. A `/` in the branch name is
# written as `%2F`, so the file stays one path component.
passed_file() {
  local branch=$1
  [[ -n $branch && $branch != *[[:space:][:cntrl:]]* ]] || fail "not a branch name: '$branch'"
  printf '%s/passed-%s' "$dir" "${branch//\//%2F}"
}

# Prints the path of a file in $dir when it exists and is not older than 30
# days, and nothing otherwise. Exits 2 when the directory cannot be read.
young_file() {
  local name=$1 found
  [[ -r $dir && -x $dir ]] || fail "cannot read $dir"
  # `find` exits non-zero when it cannot read the directory, so an unreadable
  # directory is an error here and never a skip.
  found=$(find "$dir" -maxdepth 1 -type f -name "$name" ! -mmin +"$MAX_AGE_MINUTES" -print) \
    || fail "cannot read $dir"
  [[ $found == "$dir/$name" ]] && printf '%s' "$found"
  return 0
}

# Writes stdin to $dir/$1 through a temporary file, so a reader never sees half
# a file. At the end of a pipe it runs in a shell of its own, so the caller
# must add `|| exit 2`.
write_file() {
  local name=$1 tmp
  mkdir -p "$dir" || fail "cannot create $dir"
  tmp=$(mktemp "$dir/.record.XXXXXX") || fail "cannot write in $dir"
  if ! { cat > "$tmp" && mv -f "$tmp" "$dir/$name"; }; then
    rm -f "$tmp"
    fail "cannot write $dir/$name"
  fi
}

# Removes the records of this project, and its `passed-<branch>` files, that
# are older than 30 days.
prune() {
  find "$dir" -maxdepth 1 -type f -mmin +"$MAX_AGE_MINUTES" -delete \
    || printf 'tested-tree.sh: WARN: old records in %s were not all removed\n' "$dir" >&2
}

# The suite names of a record, one per line: the words after `suites` on its
# `suites` line. Prints nothing when the record has no such line.
suites_of() {
  local line
  line=$(grep -m 1 -E '^suites( |$)' "$1") || return 0
  local -a words
  read -r -a words <<< "${line#suites}"
  [[ ${#words[@]} -gt 0 ]] && printf '%s\n' "${words[@]}"
  return 0
}

# Branch commands need no checkout.
case $command in
  passed)
    [[ $# -eq 2 ]] || usage
    file=$(passed_file "$1") || exit 2
    commit=$2
    [[ $commit =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]] || fail "not a commit id: '$commit'"
    printf '%s\n' "$commit" | write_file "${file##*/}" || exit 2
    prune
    printf 'tested-tree.sh: recorded the passed build %s of %s for %s\n' "$commit" "$1" "$project" >&2
    exit 0
    ;;
  last-passed)
    [[ $# -eq 1 ]] || usage
    file=$(passed_file "$1") || exit 2
    [[ -d $dir ]] || { printf 'tested-tree.sh: no records for %s\n' "$project" >&2; exit 1; }
    found=$(young_file "${file##*/}") || exit 2
    if [[ -n $found ]]; then
      commit=$(head -n 1 "$found") || fail "cannot read $found"
      if [[ $commit =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]]; then
        printf '%s\n' "$commit"
        exit 0
      fi
      printf 'tested-tree.sh: %s holds no commit\n' "$found" >&2
      exit 1
    fi
    printf 'tested-tree.sh: no passed build of %s for %s\n' "$1" "$project" >&2
    exit 1
    ;;
  record|check) ;;
  show) [[ $# -eq 0 ]] || usage ;;
  *) usage ;;
esac

names=("$@")
for name in "${names[@]}"; do
  [[ -n $name && $name != *[[:space:][:cntrl:]]* ]] || fail "not a suite name: '$name'"
done

tree=$(git rev-parse --verify --quiet 'HEAD^{tree}') || fail "no tree at HEAD in $(pwd)"
[[ $tree =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]] || fail "not a tree id: '$tree'"

case $command in
  record)
    # A record of the same tree keeps its names, and the new names follow,
    # each once: each named suite passed on this tree.
    suites=()
    if [[ -d $dir ]]; then
      existing=$(young_file "$tree") || exit 2
      if [[ -n $existing ]]; then
        while IFS= read -r name; do suites+=("$name"); done < <(suites_of "$existing")
      fi
    fi
    for name in "${names[@]}"; do
      seen=0
      for have in "${suites[@]}"; do [[ $have == "$name" ]] && { seen=1; break; }; done
      [[ $seen -eq 1 ]] || suites+=("$name")
    done
    {
      printf 'tree %s\ncommit %s\nrecorded %s\n' \
        "$tree" "$(git rev-parse HEAD)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      [[ ${#suites[@]} -eq 0 ]] || printf 'suites %s\n' "${suites[*]}"
    } | write_file "$tree" || exit 2
    # The new record's time is now, so the prune below never removes it.
    prune
    printf 'tested-tree.sh: recorded tree %s for %s\n' "$tree" "$project" >&2
    ;;
  check)
    [[ -d $dir ]] || { printf 'tested-tree.sh: no records for %s\n' "$project" >&2; exit 1; }
    found=$(young_file "$tree") || exit 2
    if [[ -n $found ]]; then
      missing=()
      if [[ ${#names[@]} -gt 0 ]]; then
        suites=()
        while IFS= read -r name; do suites+=("$name"); done < <(suites_of "$found")
        for name in "${names[@]}"; do
          seen=0
          for have in "${suites[@]}"; do [[ $have == "$name" ]] && { seen=1; break; }; done
          [[ $seen -eq 1 ]] || missing+=("$name")
        done
      fi
      if [[ ${#missing[@]} -eq 0 ]]; then
        printf '%s\n' "$tree"
        exit 0
      fi
      printf 'tested-tree.sh: tree %s of %s has no passed run of %s\n' "$tree" "$project" "${missing[*]}" >&2
      exit 1
    fi
    printf 'tested-tree.sh: tree %s was not tested by a pull request build of %s\n' "$tree" "$project" >&2
    exit 1
    ;;
  show)
    [[ -d $dir ]] || { printf 'tested-tree.sh: no records for %s\n' "$project" >&2; exit 1; }
    found=$(young_file "$tree") || exit 2
    if [[ -n $found ]]; then
      cat "$found" || fail "cannot read $found"
      exit 0
    fi
    printf 'tested-tree.sh: tree %s has no record for %s\n' "$tree" "$project" >&2
    exit 1
    ;;
esac
