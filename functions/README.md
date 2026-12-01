# Firebase backend deployment

This repository is hosted by GitHub Pages. Realtime Database Rules and Cloud Functions are deployed separately to Firebase.

## One-time setup

1. Install the Firebase CLI: `npm install -g firebase-tools`
2. Sign in: `firebase login`
3. Open this repository folder in PowerShell.
4. Install the function dependencies: `npm install --prefix functions`
5. Deploy the database rules and the callable deletion function:

```powershell
firebase deploy --only database,functions:deleteRoomIfAllowed
```

The function is deployed to `europe-west1`. It allows room deletion by the original creator, or by the only remaining non-viewer member. The function checks the actual Realtime Database membership inside an atomic transaction; the browser's participant count is not trusted.

**Billing:** Firebase Cloud Functions requires the Blaze plan and a linked Cloud Billing account. Check the project's plan before deploying. Firebase currently provides a monthly no-cost invocation/compute allowance on Blaze, but deployment and usage are still subject to Google's billing terms.

The app can still delete a room directly as its original creator using the Realtime Database Rules. The last-member exception remains unavailable until this function is deployed.
