# shellcheck shell=bash
# Sourced by install.sh and the installer package's postinstall. Tested by enrollment-test.sh.

# Returns 0 for accepted, 1 for refused, 2 for an inconclusive check, and 3 for an empty key file.
check_signing_key() {
  local secret_file="$1" server_origin="$2" timestamp signed signature mac_id reply status
  local body='{"kind":"key-check"}' headers=()
  timestamp="$(date -u +%s)" || return 2
  # Read the key from stdin and match the daemon's JSON and legacy key formats.
  if signed="$(perl -MDigest::SHA=hmac_sha256_hex -MJSON::PP -MEncode=decode,encode,FB_CROAK -0777 -e '
    # Re-encode before coercing scalars so JSON numbers cannot pass as strings.
    sub is_string { encode_json([$_[0]]) =~ /\A\["/ }
    my ($timestamp, $body) = @ARGV;
    my $key = eval { decode("UTF-8", <STDIN> // "", FB_CROAK) };
    exit 2 unless defined $key;
    $key =~ s/\A\s+|\s+\z//g;
    exit 3 unless length($key);
    my $mac_id;
    if ($key =~ /\A\{/) {
      my $credentials = eval { decode_json(encode("UTF-8", $key)) };
      exit 2 unless ref($credentials) eq "HASH";
      ($mac_id, $key) = @$credentials{qw(macId signingKey)};
      exit 2 unless is_string($mac_id) && $mac_id =~ /\A[a-zA-Z0-9_-]{1,128}\z/
        && is_string($key) && length($key);
    }
    my $prefix = defined($mac_id) ? "mac:$mac_id." : "";
    print hmac_sha256_hex(encode("UTF-8", "$prefix$timestamp.$body"), encode("UTF-8", $key));
    print " $mac_id" if defined $mac_id;
  ' -- "$timestamp" "$body" < "$secret_file")"; then
    IFS=' ' read -r signature mac_id <<< "$signed"
  else
    [[ $? -eq 3 ]] && return 3
    printf 'The local signing key file is unreadable or invalid.\n'
    return 2
  fi
  if [[ -n "$mac_id" ]]; then
    headers+=(--header "X-Nightloch-Mac-Id: $mac_id")
  fi
  reply="$(printf '%s' "$body" | curl --disable --silent --show-error --proto '=https' \
    --connect-timeout 10 --max-time 60 --globoff --header 'Content-Type: application/json' \
    --header "X-Nightloch-Timestamp: $timestamp" --header "X-Nightloch-Signature: $signature" \
    ${headers[@]+"${headers[@]}"} --data-binary @- --write-out '\n%{http_code}' \
    "${server_origin}/v1/check-key")" || return 2
  status="${reply##*$'\n'}"
  printf '%s' "${reply%$'\n'*}" | perl -MJSON::PP -0777 -e '
    my $reply = eval { decode_json(<STDIN> // "") };
    exit 2 unless ref($reply) eq "HASH" && JSON::PP::is_bool($reply->{accepted});
    exit 0 if $ARGV[0] eq "200" && $reply->{accepted};
    exit 1 if $ARGV[0] eq "401" && !$reply->{accepted};
    exit 2;
  ' -- "$status"
}

prepare_credentials() (
  set +x
  umask 077
  local secret_file="$1" server_url="$2" secret_dir="${1%/*}"
  local enroll="${3:-enroll_from_terminal}" server_origin scheme host port archive enrollment_note=''
  local key_status=0 key_check_detail
  # Curl's own parser, not the characters on screen, chooses the host. Userinfo
  # ("@"), a backslash before "@", and a brace glob send the Enrollment Code to
  # another host, or to every host in the set. Allow one literal https host.
  local origin_re='^([Hh][Tt][Tt][Pp][Ss])://([A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(:([0-9]{1,5}))?(/[^?#]*)?(\?[^#]*)?(#.*)?$'

  mkdir -p "$secret_dir" && chown root:wheel "$secret_dir" && chmod 0700 "$secret_dir" || return 1
  # Keep the lock on this file descriptor until setup exits, even on interruption.
  exec 9>>"${secret_file}.lock" || return 1
  if ! perl -MFcntl=:flock -e 'exit !flock(STDIN, LOCK_EX | LOCK_NB)' <&9; then
    echo 'Another Nightloch installer is preparing this Mac. Try again when it finishes.' >&2
    return 1
  fi

  # As with daemon reports, the credential endpoints are rooted at the server origin.
  if [[ ! "$server_url" =~ $origin_re ]]; then
    echo 'NIGHTLOCH_SERVER_URL must be an HTTPS URL to enroll this Mac.' >&2
    return 1
  fi
  scheme="${BASH_REMATCH[1]}"
  host="${BASH_REMATCH[2]}"
  port="${BASH_REMATCH[4]}"
  if [[ -n "$port" ]] && (( 10#$port < 1 || 10#$port > 65535 )); then
    echo 'NIGHTLOCH_SERVER_URL must be an HTTPS URL to enroll this Mac.' >&2
    return 1
  fi
  server_origin="${scheme}://${host}"
  if [[ -n "$port" ]]; then
    server_origin="${server_origin}:${port}"
  fi

  if [[ -f "$secret_file" ]]; then
    chown root:wheel "$secret_file" && chmod 0600 "$secret_file" || return 1
    key_check_detail="$(check_signing_key "$secret_file" "$server_origin")" || key_status=$?
    case "$key_status" in
      0)
        echo "==> Reusing existing HMAC key at ${secret_file}"
        return 0 ;;
      1)
        archive="$(mktemp "${secret_file}.revoked.XXXXXX")" || return 1
        if ! perl -e 'exit !rename($ARGV[0], $ARGV[1])' -- "$secret_file" "$archive"; then
          rm -f "$archive"
          echo "Nightloch refused this Mac's signing key, but the installer could not set it aside." >&2
          return 1
        fi
        echo "Nightloch refused this Mac's signing key. The old key was saved at ${archive}."
        enrollment_note="Nightloch no longer accepts this Mac's signing key. " ;;
      3) ;; # An empty file needs initial enrollment.
      *)
        echo "Could not check this Mac's signing key with Nightloch. The existing key was kept. ${key_check_detail:-Check your connection and try again.}" >&2
        return 1 ;;
    esac
  elif [[ -e "$secret_file" || -L "$secret_file" ]]; then
    printf 'Cannot store Nightloch credentials at %s. The path must be a regular file.\n' "$secret_file" >&2
    return 1
  fi

  "$enroll" "$secret_file" "$server_origin" "$enrollment_note"
)

enroll_from_terminal() {
  local secret_file="$1" server_origin="$2" enrollment_note="$3" code
  echo "${enrollment_note}Get an Enrollment Code from your Nightloch Dashboard at ${server_origin}."
  if ! IFS= read -r -s -p 'Enrollment Code: ' code || [[ -z "$code" ]]; then
    printf '\nAn Enrollment Code is required to install Nightloch on this Mac.\n' >&2
    return 1
  fi
  printf '\n'
  enroll_mac "$secret_file" "$server_origin" "$code"
}

enroll_mac() (
  local secret_file="$1" server_origin="$2" code="$3" mac_name response status
  mac_name="$(scutil --get ComputerName 2>/dev/null)" || mac_name="$(hostname -s)" || return 1

  response="$(mktemp "${secret_file}.XXXXXX")" || return 1
  trap 'rm -f "$response"' EXIT
  if ! status="$(printf '%s' "$code" | perl -MJSON::PP -MEncode=decode,FB_CROAK -0777 -e '
    print encode_json({ code => decode("UTF-8", <STDIN>, FB_CROAK), macName => decode("UTF-8", $ARGV[0], FB_CROAK) });
  ' -- "$mac_name" | curl --disable --silent --show-error --proto '=https' --connect-timeout 10 --max-time 60 \
    --globoff --header 'Content-Type: application/json' --data-binary @- --output "$response" --write-out '%{http_code}' \
    "${server_origin}/v1/enroll")"; then
    echo 'Could not confirm enrollment for this Mac. Check the Dashboard before trying again.' >&2
    return 1
  fi

  # Store the response as one file so the Mac ID and signing key are published together.
  perl -MJSON::PP -0777 -e '
    my ($status) = @ARGV;
    my $reply = eval { decode_json(<STDIN> // "") };
    if ($status eq "201") {
      exit 0 if ref($reply) eq "HASH"
        && ($reply->{macId} // "") =~ /\A[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\z/
        && ($reply->{signingKey} // "") =~ /\A[0-9a-f]{64}\z/;
      print STDERR "Nightloch returned invalid credentials for this Mac.\n";
    } else {
      my $reason = ref($reply) eq "HASH" ? $reply->{error} : undef;
      $reason = "Try again later." unless defined($reason) && !ref($reason) && $reason =~ /\A[^\p{C}\p{Zl}\p{Zp}]+\z/;
      binmode STDERR, ":encoding(UTF-8)";
      print STDERR "Enrollment failed (HTTP $status). $reason\n";
    }
    exit 1;
  ' "$status" < "$response" || return 1

  # Rename to the exact key path so a directory can never receive the credentials.
  if ! chown root:wheel "$response" || ! chmod 0600 "$response" ||
    ! perl -e 'exit !rename($ARGV[0], $ARGV[1])' -- "$response" "$secret_file"; then
    echo 'Could not save enrollment credentials for this Mac. Check the Dashboard before trying again.' >&2
    return 1
  fi
  echo '==> Enrolled this Mac with Nightloch.'
)
