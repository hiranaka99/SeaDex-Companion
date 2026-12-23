import { defineConfig } from 'oxlint'

const SAVED_BEFORE_PART_RECORDS =
  'Results saved before part records carried this per-part field; only the results loader (server/result-model.ts) converts it. Ask the season-parts reader in shared/season-parts.ts.'

// Ownership is decided once, by server/part-ownership.ts, and read once: a release's in shared/release-ownership.ts,
// a part's in shared/season-parts.ts (see "One eligibility policy" in CODING_STANDARDS.md). A season's part records
// are read only by the season-parts reader, and the per-part fields saved before them only by the results loader.
// A season result's stored `status` and `upgrade_available` are read only by the season-status module.
const RESTRICTED_PROPERTIES = {
  ownership:
    'Ask releaseOwnership, releaseOwned or mismatchedGroups in shared/release-ownership.ts, the one reading of ownership.',
  have_by_part: SAVED_BEFORE_PART_RECORDS,
  owned_by_part: SAVED_BEFORE_PART_RECORDS,
  settled_parts: SAVED_BEFORE_PART_RECORDS,
  local_size_by_part: SAVED_BEFORE_PART_RECORDS,
  notes_by_part: SAVED_BEFORE_PART_RECORDS,
  urls: SAVED_BEFORE_PART_RECORDS,
  unavailable_parts: SAVED_BEFORE_PART_RECORDS,
  excluded_parts: SAVED_BEFORE_PART_RECORDS,
  preference_blocked: SAVED_BEFORE_PART_RECORDS,
  private_only: SAVED_BEFORE_PART_RECORDS,
  anilist_ids: SAVED_BEFORE_PART_RECORDS,
  parts:
    "Ask seasonParts, seasonPart or seasonAnilistIds in shared/season-parts.ts, the one reading of a season's part records.",
  status:
    "Ask seasonStatus, partStatus, titleStatus or upgradeAvailable in shared/season-status.ts, the one reading of a season result's stored status. A module that reads another object's `status` names it in an override in oxlint.config.ts.",
  upgrade_available:
    "Ask upgradeAvailable or seasonStatus in shared/season-status.ts, the one reading of a season result's stored status.",
}

type RestrictedProperty = keyof typeof RESTRICTED_PROPERTIES

/** An override replaces the whole list, so a file in two of them keeps only what the last one allows. */
function restrictedProperties(...allowed: RestrictedProperty[]) {
  const restricted = Object.entries(RESTRICTED_PROPERTIES)
    .filter(([property]) => !allowed.includes(property as RestrictedProperty))
    .map(([property, message]) => ({ property, message }))
  const rule: ['error', ...typeof restricted] = ['error', ...restricted]
  return { 'eslint/no-restricted-properties': rule }
}

export default defineConfig({
  plugins: ['typescript', 'unicorn', 'oxc', 'import', 'node', 'promise'],
  categories: { correctness: 'error' },
  env: { builtin: true, es2024: true },
  ignorePatterns: ['dist/**', 'static/**', 'frontend/dist/**', 'frontend/public/**'],
  rules: {
    // Copying a Set or Map before looping over it is deliberate where the loop body can change it.
    'unicorn/no-useless-spread': 'off',
    'eslint/no-empty': 'error',
    'import/no-duplicates': 'error',
    'typescript/no-explicit-any': 'error',
    'typescript/no-floating-promises': 'error',
    'typescript/no-misused-promises': 'error',
    'typescript/no-unnecessary-type-assertion': 'error',
    'typescript/no-unnecessary-template-expression': 'error',
    'typescript/prefer-includes': 'error',
    'typescript/prefer-optional-chain': 'error',
    'typescript/switch-exhaustiveness-check': 'error',
    'typescript/use-unknown-in-catch-callback-variable': 'error',
    'typescript/no-deprecated': 'error',
    // Tests run as .ts under Node's type stripping, which fails on a type-only import not marked as one.
    'typescript/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
    // Only the returns whose missing await skips a surrounding catch or finally.
    'typescript/return-await': ['error', 'error-handling-correctness-only'],
    // An AbortSignal's reason is forwarded as it was given.
    'typescript/prefer-promise-reject-errors': ['error', { allowThrowingAny: true, allowThrowingUnknown: true }],
    'eslint/preserve-caught-error': 'error',
    'eslint/no-useless-assignment': 'error',
    // `== null` deliberately matches both null and undefined.
    'eslint/eqeqeq': ['error', 'always', { null: 'ignore' }],
    'oxc/no-accumulating-spread': 'error',
    'unicorn/require-array-join-separator': 'error',
    // Untrusted JSON and form input is deliberately coerced with String(value ?? '').
    'typescript/no-base-to-string': 'off',
    // Default sort order is intended for strings; numbers and mixed arrays still need a comparator.
    'typescript/require-array-sort-compare': ['error', { ignoreStringArrays: true }],
    ...restrictedProperties(),
    // A release's episodes are read once, by the season scope; see docs/maintainability/season-scope.md.
    'eslint/no-restricted-imports': [
      'error',
      {
        patterns: [
          {
            group: ['**/shared/releases.js', './releases.js'],
            importNames: ['episodeFromFilename', 'episodeTitle'],
            message:
              "Read a release's episodes through server/season-scope.ts or server/episode-map.ts, the one reading of them.",
          },
        ],
      },
    ],
  },
  overrides: [
    {
      files: ['server/**', 'shared/**', 'tests/**', 'scripts/**'],
      env: { node: true },
    },
    {
      // The season scope and the episode map it reads files with are the one reading of a release's episodes; tests
      // check the parser and the scope's output.
      files: ['server/season-scope.ts', 'server/episode-map.ts', 'tests/**'],
      rules: { 'eslint/no-restricted-imports': 'off' },
    },
    {
      // A release's `ownership` is read by its one reader and written by the part pick.
      files: ['shared/release-ownership.ts', 'server/part-pick.ts'],
      rules: restrictedProperties('ownership'),
    },
    {
      // The assessment writes the part records and the season's `status` and `upgrade_available`, from the season
      // layout's parts and the part picks.
      files: ['server/assessment.ts'],
      rules: restrictedProperties('parts', 'status', 'upgrade_available'),
    },
    {
      // The season layout's `parts` are its own.
      files: ['server/season-layout.ts'],
      rules: restrictedProperties('parts'),
    },
    {
      // The scripts replay the assessment and print its layout's parts and each release's `ownership`.
      files: ['scripts/**'],
      rules: restrictedProperties('ownership', 'parts'),
    },
    {
      // These scripts also read HTTP responses' `status`.
      files: ['scripts/lib/catalog-sources.mjs', 'scripts/replay-seadex.mjs'],
      rules: restrictedProperties('ownership', 'parts', 'status'),
    },
    {
      // The ignore rules mark the part records, on the server and in the library as it shows a rule at once. The season
      // scope's `parts` are the layout's, and the Usenet runtime's its own components.
      files: [
        'server/user-rules.ts',
        'frontend/src/ignore-rules.ts',
        'server/season-scope.ts',
        'server/usenet-runtime.ts',
      ],
      rules: restrictedProperties('parts'),
    },
    {
      // The library view copies the part records for the browser, without their saved SeaDex listing.
      files: ['server/results-view.ts'],
      rules: restrictedProperties('parts'),
    },
    {
      // The season-parts reader reads the part records, and `isUnmatched` recognises results saved before match statuses
      // by their stored `status`.
      files: ['shared/season-parts.ts'],
      rules: restrictedProperties('parts', 'status', 'upgrade_available'),
    },
    {
      // The season-status module is the one reading of a season result's stored `status` and `upgrade_available`.
      files: ['shared/season-status.ts'],
      rules: restrictedProperties('status', 'upgrade_available'),
    },
    {
      // These read another object's `status`, never a season result's: an HTTP response's, or that of an error or a
      // result made from one, in each; also an AniList error's (anilist), a Prowlarr indexer's (prowlarr), an SABnzbd
      // answer's, queue slot's or job's (sabnzbd, sabnzbd-adapter), an AnimeTosho entry's (animetosho), a download unit's
      // (download-preflight, download-submit), a Sonarr or Radarr import queue item's (import-follow), and a settled
      // promise's (library, concurrency).
      files: [
        'server/http.ts',
        'server/catalog-client.ts',
        'server/indexer-http.ts',
        'server/usenet-provider-types.ts',
        'server/integration-tests.ts',
        'server/updates.ts',
        'server/usage-report.ts',
        'server/index.ts',
        'server/anilist.ts',
        'server/qbittorrent.ts',
        'server/prowlarr.ts',
        'server/sabnzbd.ts',
        'server/sabnzbd-adapter.ts',
        'server/animetosho.ts',
        'server/download-preflight.ts',
        'server/download-submit.ts',
        'server/import-follow.ts',
        'server/library.ts',
        'server/concurrency.ts',
      ],
      rules: restrictedProperties('status'),
    },
    {
      // These read another object's `status`, never a season result's: an HTTP response's and the Prowlarr search
      // status (api), a download unit's (usenet-review), a bulk review row's or its outcome's (bulk-review,
      // UpgradePlan, BulkReviewParts, BulkPlanSummary), a release row's send status (ReleaseDetails), and the scan status the
      // server reports (App, TopBar, SidebarStatus, OperationCenter, ConfigTab).
      files: [
        'frontend/src/api.ts',
        'frontend/src/usenet-review.ts',
        'frontend/src/bulk-review.ts',
        'frontend/src/components/UpgradePlan.tsx',
        'frontend/src/components/BulkReviewParts.tsx',
        'frontend/src/components/BulkPlanSummary.tsx',
        'frontend/src/components/ReleaseDetails.tsx',
        'frontend/src/App.tsx',
        'frontend/src/components/TopBar.tsx',
        'frontend/src/components/SidebarStatus.tsx',
        'frontend/src/components/OperationCenter.tsx',
        'frontend/src/components/ConfigTab.tsx',
      ],
      rules: restrictedProperties('status'),
    },
    {
      // A season match request names its AniList entries as `anilist_ids`.
      files: ['server/library-routes.ts'],
      rules: restrictedProperties('anilist_ids'),
    },
    {
      // The results loader reads every saved field, converting the per-part fields of older saves, and tests build them.
      files: ['server/result-model.ts', 'tests/**'],
      rules: { 'eslint/no-restricted-properties': 'off' },
    },
    {
      files: ['tests/**'],
      rules: {
        // node:test registers top-level test() and describe() calls without awaiting them; every other promise in a
        // test is awaited, so a function that turns async cannot leave an unawaited call behind.
        'typescript/no-floating-promises': [
          'error',
          {
            allowForKnownSafeCalls: [
              { from: 'package', package: 'node:test', name: ['test', 'describe', 'it', 'suite'] },
            ],
          },
        ],
        // Test helpers return bags of closures that are destructured, which this rule mistakes for methods.
        'typescript/unbound-method': 'off',
        // Tests sort strings and tuples only to compare them with an expected list in a stable order.
        'typescript/require-array-sort-compare': 'off',
      },
    },
    {
      files: ['frontend/src/**'],
      plugins: ['typescript', 'unicorn', 'oxc', 'import', 'promise', 'react', 'jsx-a11y'],
      env: { browser: true },
      rules: {
        // The React compiler is not used, so its purity and memoization rules do not apply.
        'react/immutability': 'off',
        'react/purity': 'off',
        'react/refs': 'off',
        'react/set-state-in-effect': 'off',
        'react/use-memo': 'off',
        'react/button-has-type': 'error',
        // Effects and memos key on derived values (scope strings, signatures) rather than every closure they read.
        'react-hooks/exhaustive-deps': 'off',
        // ARIA roles on existing elements are kept where native elements would change layout or behavior.
        'jsx-a11y/prefer-tag-over-role': 'off',
        // Labels wrap their input and visible text, which this rule does not recognize.
        'jsx-a11y/label-has-associated-control': 'off',
        // Scrollable regions take focus so they can be scrolled from the keyboard.
        'jsx-a11y/no-noninteractive-tabindex': 'off',
        // Keyboard handling is delegated from containers, dialogs and roving-focus tab lists.
        'jsx-a11y/interactive-supports-focus': 'off',
        'jsx-a11y/no-noninteractive-element-interactions': 'off',
        'jsx-a11y/no-static-element-interactions': 'off',
        // The sign-in form focuses its first field on purpose.
        'jsx-a11y/no-autofocus': 'off',
        // aria-description is part of ARIA 1.3 and is supported on buttons.
        'jsx-a11y/role-supports-aria-props': 'off',
      },
    },
  ],
})
