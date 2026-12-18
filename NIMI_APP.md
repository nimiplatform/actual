# Actual Budget

Actual Budget is a local-first personal finance and envelope budgeting workspace running SQLite WebAssembly directly in your browser on Nimi Desktop and Hosted Web. Every core budgeting workflow—creating local budgets, envelope or tracking budgeting, accounts, transactions, schedules, rules, reports, CSV/OFX/QFX/CAMT import, and `.zip` export—opens immediately in Guest Preview mode with zero remote sync server or sign-in required. On-demand Nimi Runtime AI assistance and Nimi PC backup archives connect through your Nimi PC only when you choose to use them.

## First steps

1. Open Actual Budget and choose **Start budgeting** to create a fresh local budget, **Try the demo** to explore sample accounts and categories, or **Import my budget** to load an existing Actual `.zip` export—no sign-in or external sync server is required.
2. Manage accounts, log or import transactions, assign envelope budgets, and inspect cashflow or net worth reports right inside the local SQLite database.
3. Open **Nimi AI & Backup** from the sidebar (or from the welcome screen for Nimi PC restore) to access on-demand AI and backup tools:
   - **Budget & Cashflow Insights (`advisor`):** Review the current month's category summary and stream actionable spending insights, variance observations, and category suggestions for uncategorized transactions.
   - **Transaction & Receipt Parser (`advisor` + optional `ocr`):** Paste a receipt, SMS alert, or bank note—or upload a receipt image to extract text with Document OCR—then review and edit the parsed payee, date, amount, and category before explicitly clicking **Add transaction** to record it into a selected account.
   - **Nimi PC Backups:** Save verified `.zip` archives of your active budget to your Nimi PC managed storage and restore any saved archive explicitly.

## Models and configuration

All AI routing and provider credentials live in Nimi Center on your Nimi PC. Actual Budget never asks for or stores external API keys.

- **AI Budget & Spending Advisor (`advisor`, required for AI):** Powers monthly budget and cashflow analysis, uncategorized transaction category suggestions, and structured transaction parsing from receipt or bank text.
- **Receipt Scanner (`ocr`, optional):** Powers local receipt image text extraction via `document.ocr`. Text-based receipt parsing and budget insights continue to work even when `ocr` is unset.

> AI insights and category suggestions are informational budgeting aids only and are **not** licensed financial, tax, or investment advice. Actual Budget never modifies your ledger silently—every transaction entry or category update requires your explicit confirmation.

## Data handling and storage

- **Local-first SQLite workspace (Guest Preview):** Your budgets, accounts, transactions, rules, and preferences stay locally on your device in browser OPFS / IndexedDB storage and are **never** uploaded automatically to Nimi PC or any third-party server.
- **Nimi PC Budget Archive Backups (on-demand):** When you explicitly click **Save Backup to Nimi PC**, Actual exports a standard `.zip` archive (`db.sqlite` and `metadata.json`), computes its SHA-256 digest, stores the binary archive in Nimi PC Runtime managed asset storage (`assets`), and records metadata in a lightweight index. Restoring verifies SHA-256 integrity before importing.
- **Guest isolation and sign-out:** Connecting Nimi PC never merges or overwrites your local budgets silently. If you already have local budgets when connecting, you choose explicitly whether to save a backup to Nimi PC. On sign-out, account switch, or revocation, in-flight AI streams and OCR jobs are cancelled immediately and cached Nimi PC backup listings are cleared from memory.

## Known limitations

- **Interactive session execution:** AI text streams and receipt OCR jobs run while the app tab stays open. Closing or reloading cancels in-flight jobs cleanly.
- **Separate Desktop and Web partitions:** Nimi Desktop (`managed-web`) and Hosted Web (`web`) use separate Runtime storage registrations. To move a budget between carriers, export and import an Actual `.zip` file.
- **Optional external sync server:** Actual's optional self-hosted sync server connection remains available under server settings, but is completely optional; Nimi PC backup archives work without running an external sync server.

## Help and source

- Adapted repository: https://github.com/nimiplatform/actual
- Issue tracker and support: https://github.com/nimiplatform/actual/issues
- Upstream Actual Budget project (MIT): https://github.com/actualbudget/actual
- Actual Budget documentation: https://actualbudget.org/docs/
