# Working on Diesel Monitor

- Define and verify the requested outcome. Keep changes minimal and scoped; do not make unrelated refactors.
- Before changing publishing behavior, run `bash scripts/check.sh` in a fresh isolated checkout without real credentials. It runs the existing Telegram and Instagram regression checks with synthetic credentials; it is not a network sandbox. Run the relevant additional existing parser, data, front-end, security, video and build checks when changing those areas. Do not edit checks to hide a failure.
- Do not call live publishing endpoints, send posts, change production data or schedules, or deploy unless explicitly authorized. Review the diff, report actual test results, and provide rollback.
- Changes to main trigger the existing Pages deployment workflow. Use a separate branch and PR, review and obtain approval before merging; a green publication test is not a substitute for validating the relevant build or live result.
