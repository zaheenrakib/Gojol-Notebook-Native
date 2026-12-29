# GojolBook Build Guide

This guide explains how to build the **GojolBook** application (both for testing with an installable `.apk` file and for production).

---

## 1. Troubleshooting "eas: command not found"

If you get an error like `eas: command not found` or `bash: [200~eas: command not found` when trying to run the build, it means the Expo EAS Command Line Interface (CLI) is either not installed on your system or not present in your system's PATH.

### Fix 1: Run it using `npx` (No installation needed)
You can run any EAS command without installing it globally by prefixing it with `npx`:
```bash
# Verify EAS is working
npx eas-cli --version

# Log in to your Expo Account
npx eas-cli login

# Start the Android build (Installable APK)
npx eas-cli build --platform android --profile preview
```

### Fix 2: Install EAS CLI Globally
To install the `eas` command globally so you can use it directly:
```bash
# Install EAS CLI globally
npm install -g eas-cli

# After installation, restart your terminal and verify
eas --version
```

---

## 2. Step-by-Step Build Instructions (Using EAS Cloud)

We recommend using Expo Application Services (EAS) to build the app. EAS runs the compilation in the cloud, so you don't need Android Studio or Xcode installed on your computer.

### Step 2.1: Log in to Expo
Log in with your Expo credentials:
```bash
npx eas-cli login
```

### Step 2.2: Run the Build Command

#### 📱 For Testing on Android (Generate APK)
We have configured the `preview` profile in your `eas.json` to build an `.apk` file. This is the file you can download and install directly on your phone.
```bash
npx eas-cli build --platform android --profile preview
```

#### 📦 For Play Store Release (Generate AAB)
To build the final bundle for submitting to Google Play:
```bash
npx eas-cli build --platform android --profile production
```

#### 🍏 For iOS (iPhone Testing & App Store)
```bash
# Ad-Hoc / TestFlight Testing
npx eas-cli build --platform ios --profile preview

# Apple App Store Submission
npx eas-cli build --platform ios --profile production
```

---

## 3. How to Install the APK on Your Phone

Once `npx eas-cli build --platform android --profile preview` is completed:

1.  The terminal will print a **download link** and display a **QR Code**.
2.  Scan the QR Code with your phone camera, or open the link on your phone.
3.  Download the `.apk` file.
4.  If your phone warns you about installing from "Unknown Sources" (since it is a custom debug/test build), go to your phone settings and tap **Allow from this source** to proceed with the installation.
5.  Launch the app! It will show up on your home screen as **GojolBook** and load your SQLite database without any issues.

---

## 4. Local Building (Alternative)
If you want to build locally on your own computer instead of using Expo's cloud servers (requires Android SDK / Android Studio configured on your PC):

```bash
# Android Release Build
npx expo run:android --variant release

# iOS Release Build (requires macOS & Xcode)
npx expo run:ios --configuration Release
```
