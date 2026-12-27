#!/usr/bin/env bash
# Remembers which trees a pull request's build has tested, so that the build of
# `dev`, `beta` or `prod` that follows a squash merge does not test the same
# tree again (BF-058):
#
#   tested-tree.sh record <project>
#   tested-tree.sh check <project>
#
# Both run inside the project's checkout and read the id of `HEAD^{tree}`. A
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
# and removes the records of that project that are older than 30 days.
#
# `check`: the build of `dev`, `beta` or `prod` runs it once. It exits 0 and
# prints the tree id, and nothing else on stdout, when that tree is recorded
# for this project and the record is not older than 30 days. Any other exit
# means "test it": 1 when the tree is not recorded, 2 when the question could
# not be answered (no checkout, no $JENKINS_HOME, an unreadable directory, a bad
# argument). The build reads every failure as a reason to run its stages.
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

usage() { fail "usage: tested-tree.sh record|check <project>"; }

[[ $# -eq 2 ]] || usage
command=$1 project=$2

# A project name is one path component.
[[ $project =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || fail "not a project name: '$project'"
[[ -n ${JENKINS_HOME:-} ]] || fail "JENKINS_HOME is not set"

dir="$JENKINS_HOME/vertair-tested-trees/$project"

tree=$(git rev-parse --verify --quiet 'HEAD^{tree}') || fail "no tree at HEAD in $(pwd)"
[[ $tree =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]] || fail "not a tree id: '$tree'"

case $command in
  record)
    mkdir -p "$dir" || fail "cannot create $dir"
    tmp=$(mktemp "$dir/.record.XXXXXX") || fail "cannot write in $dir"
    if ! { printf 'tree %s\ncommit %s\nrecorded %s\n' \
             "$tree" "$(git rev-parse HEAD)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$tmp" \
           && mv -f "$tmp" "$dir/$tree"; }; then
      rm -f "$tmp"
      fail "cannot write $dir/$tree"
    fi
    # The new record's time is now, so the prune below never removes it.
    find "$dir" -maxdepth 1 -type f -mmin +"$MAX_AGE_MINUTES" -delete \
      || printf 'tested-tree.sh: WARN: old records in %s were not all removed\n' "$dir" >&2
    printf 'tested-tree.sh: recorded tree %s for %s\n' "$tree" "$project" >&2
    ;;
  check)
    [[ -d $dir ]] || { printf 'tested-tree.sh: no records for %s\n' "$project" >&2; exit 1; }
    [[ -r $dir && -x $dir ]] || fail "cannot read $dir"
    # `find` exits non-zero when it cannot read the directory, so an unreadable
    # directory is an error here and never a skip.
    found=$(find "$dir" -maxdepth 1 -type f -name "$tree" ! -mmin +"$MAX_AGE_MINUTES" -print) \
      || fail "cannot read $dir"
    if [[ $found == "$dir/$tree" ]]; then
      printf '%s\n' "$tree"
      exit 0
    fi
    printf 'tested-tree.sh: tree %s was not tested by a pull request build of %s\n' "$tree" "$project" >&2
    exit 1
    ;;
  *) usage ;;
esac
