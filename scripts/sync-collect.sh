#!/usr/bin/env bash
# Черга зберігає SHA події. Після очікування беремо лише сумісні дані з main.
set -euo pipefail
[[ ${GITHUB_REF:-} == refs/heads/main && ${GITHUB_SHA:-} =~ ^[0-9a-f]{40}$ ]]
git diff --quiet HEAD --
git diff --cached --quiet
git merge-base --is-ancestor "$GITHUB_SHA" HEAD
git fetch --no-tags origin refs/heads/main
git merge-base --is-ancestor HEAD FETCH_HEAD
# Не підміняємо код, залежності, workflow чи конфігурацію під час очікування.
git diff --quiet "$GITHUB_SHA" FETCH_HEAD -- . \
  ':(exclude,glob)public/data/*.json' ':(exclude,glob)public/cards/*.jpg' ':(exclude,glob)public/reels/*.mp4'
# Не дозволяємо підмінити вхідні дані посиланням або виконуваним файлом.
git ls-tree -r FETCH_HEAD public/data public/cards public/reels | awk '$1 != "100644" { exit 1 }'
git diff --quiet --diff-filter=D --no-renames "$GITHUB_SHA" FETCH_HEAD -- \
  public/data/{tg-post,tg-news-posted,news,latest,history,factors,collect-log,ev-stations}.json
git merge --ff-only FETCH_HEAD
