# Security policy

## Reporting a vulnerability

Please do not publish room codes, authentication tokens, private keys, service-account
files, personal data, or screenshots containing those values in public issues.

For a suspected vulnerability, use GitHub's private vulnerability reporting for this
repository when it is available. If private reporting is not enabled, contact the
repository maintainer through their GitHub profile before sharing technical details
publicly.

## Public configuration

The Firebase web API key in the browser application is public configuration, not an
administrator credential. Database access must remain protected by the Realtime
Database Security Rules. Never put Firebase Admin credentials, service-account JSON,
Telegram bot tokens, or other server secrets into browser JavaScript or this repository.

## Data minimization

Room codes act as invitation credentials. Share them only with intended participants.
The application uses anonymous Firebase Authentication; the resulting Firebase UID is
a pseudonymous technical identifier, not an email address or verified identity.
