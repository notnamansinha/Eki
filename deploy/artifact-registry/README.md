# Artifact Registry cleanup policy

`cleanup-policy.json` is the cleanup policy for the Artifact Registry repository `eki` in `asia-south2`. It keeps the 5 newest image versions and deletes every other version older than 7 days, so the serving image stays available for cold starts and rollbacks ([issue #578](https://github.com/notnamansinha/Eki/issues/578)).

The repository owner applies it; no workflow does. Run this from an account with `roles/artifactregistry.repoAdmin`:

```sh
gcloud artifacts repositories set-cleanup-policies eki \
  --project bustrack-be165 --location asia-south2 \
  --policy deploy/artifact-registry/cleanup-policy.json \
  --no-dry-run
```

Read it back with `gcloud artifacts repositories describe eki --project bustrack-be165 --location asia-south2`. To test without deleting, pass `--dry-run` instead of `--no-dry-run`.
