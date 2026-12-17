# shellcheck shell=bash
# Sourced by install.sh and the installer package's postinstall. Tested by enrollment-test.sh.

prepare_credentials() (
  set +x
  umask 077
  local secret_file="$1" server_url="$2" secret_dir="${1%/*}"
  local server_origin code mac_name response status scheme host port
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

  if [[ -f "$secret_file" ]]; then
    chown root:wheel "$secret_file" && chmod 0600 "$secret_file" || return 1
    if grep -q '[^[:space:]]' "$secret_file"; then
      echo "==> Reusing existing HMAC key at ${secret_file}"
      return 0
    elif [[ $? -ne 1 ]]; then
      return 1
    fi
  elif [[ -e "$secret_file" || -L "$secret_file" ]]; then
    printf 'Cannot store Nightloch credentials at %s. The path must be a regular file.\n' "$secret_file" >&2
    return 1
  fi

  # As with daemon reports, /v1/enroll is rooted at the server origin.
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

  echo "Get an Enrollment Code from your Nightloch Dashboard at ${server_origin}."
  if ! IFS= read -r -s -p 'Enrollment Code: ' code || [[ -z "$code" ]]; then
    printf '\nAn Enrollment Code is required to install Nightloch on this Mac.\n' >&2
    return 1
  fi
  printf '\n'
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
