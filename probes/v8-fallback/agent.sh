#!/bin/sh
set -eu
# Pass presence bits only; the secret fixture arrives by a Paperclip secret_ref.
exec /usr/local/bin/node /v8-probe/probe.mjs agent "$1" \
  "0${PAPERCLIP_SECRETS_MASTER_KEY+1}" "0${PAPERCLIP_DECISION_SIGNING_SECRET+1}" \
  "0${BETTER_AUTH_SECRET+1}" "0${V1214_WITNESS+1}"
