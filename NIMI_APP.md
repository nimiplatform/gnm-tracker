# GNM Tracker

Choose a character and open **Pose** to make it smile, wink or turn its head. Drag on the face to change the view and scroll to zoom. **Add GLB** opens your own self-contained, rigged OpenXR avatar.

**Open motion** plays a version 1 facial motion JSON file with 68 expression channels, head rotation and left and right eye rotation. Drag the timeline, mirror the performance or switch characters. Untracked sections return to neutral. Editing a pose pauses playback.

## Capture a performance

Tracking requires a Windows x64 PC with a CUDA-capable NVIDIA GPU. Offline analysis may take several minutes.

Connect to your PC and configure **Face tracking** in Nimi Center. Choose **Track video** to capture one performer from an MP4. The original video plays alongside the character. Use **Hide video** for a larger view, or **Compare video** to reselect the original for local playback without processing it again.

Use one H.264 video stream in 8-bit 4:2:0 format, up to 256 MiB, 300 frames and 160 million pixels in total. Each frame can have up to 2,073,600 pixels, a long side up to 1,920 pixels and an aspect ratio up to 4:1. Playback follows the source timestamps.

## Make a head from a portrait

Reconstruction uses the CPU on your Windows x64 PC.

Connect to your PC and configure **Head reconstruction** in Nimi Center. Choose **New head** and select a JPEG or PNG of one person, up to 32 MiB and 16 million pixels. Use a clear, unobstructed face. The maximum aspect ratio is 4:1 in either orientation. Reconstruction runs locally on your PC. It produces a rigged head with basic colors. It does not reproduce hair or photo textures.

## Save your work

**Save project** creates a new copy on your connected PC, even if you reuse a title. In **Projects**, choose a title to open the saved character, pose or motion, playhead and mirror setting.

- **Use motion** keeps your character and loads another project's recording at its saved playhead and mirror setting. It replaces your current pose, motion and video comparison.
- **Use character** keeps your current performance, video, playhead and mirror setting.

If you change projects or edit your work during processing, choose **Apply head** or **Apply motion** to use the result in your current project. **Discard** leaves your edits intact.

Unsaved changes are lost when you close the app or open a different project. Photos and videos are temporary local processing inputs. Projects exclude the original media and audio. You can play saved motion without the source video or a configured model.

If the connection drops after you submit, keep this window open. A reload in the same window keeps the request ID and task type, without the original file. Reconnect with the same account and choose **Check result** to look up the original request without running it again. Results may expire. **Forget request** lets you start another task without stopping work already running on your PC. Signing out or losing access clears the request from this window.

[Report a problem with this edition](https://github.com/nimiplatform/gnm-tracker/issues).
