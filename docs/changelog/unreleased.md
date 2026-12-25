# Unreleased

## Added

- An OpenRouter account gains newer versions of the models it names, without anyone adding them. The hourly sweep used to skip OpenRouter, because the operator picks its models, so a new version of a chosen model stayed unreachable until someone typed its id. Now `tencent/hy4-flash` on the list brings in `tencent/hy4.1-flash`, and `deepseek/deepseek-v4.1-flash-1017` brings in `-1214`: same vendor, same line, same variant, published later. The older version stays, an id an operator removed does not come back while the removal is remembered, and an account with "Add new models the provider lists" off, or with no list, is left alone. The first sweep after the upgrade adds what is newer today; each account's change is one `account.supported_models_changed` audit row. A name on a list moves no request: a client still picks the model, at that model's price. Pinned by `test/unit/models/model-line.test.ts` and `test/unit/accounts/auto-add-models.test.ts`.
