#!/usr/bin/env python3
"""Write site/operator.json: who runs this copy of the store, for the privacy policy.

The details come from the environment at deploy time (GitHub Actions repository variables),
never from the repository, so a fork shows no one's name until its owner sets their own:

  STORE_OPERATOR_NAME     person or organisation responsible for the store
  STORE_OPERATOR_ADDRESS  postal address; use "\\n" or real line breaks between lines
  STORE_OPERATOR_EMAIL    contact address for privacy questions and requests
  GITHUB_REPOSITORY       set by GitHub Actions: owner/name of the repository

Empty values are left out. Without a name, the policy says the operator hasn't been set.
"""
import json
import os
import pathlib

out = {}
for key, env in [("name", "STORE_OPERATOR_NAME"), ("address", "STORE_OPERATOR_ADDRESS"),
                 ("email", "STORE_OPERATOR_EMAIL"), ("repository", "GITHUB_REPOSITORY")]:
    value = os.environ.get(env, "").replace("\\n", "\n").strip()
    if value:
        out[key] = value

path = pathlib.Path(__file__).resolve().parent.parent / "site" / "operator.json"
path.write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
print(f"wrote {path.name}: {', '.join(sorted(out)) or 'nothing set'}")
