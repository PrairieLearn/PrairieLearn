# Video playback

!!! danger "Do not upload video files to PrairieLearn"

    Video files can make course repositories large and slow to synchronize. Host videos on YouTube and embed them in your questions instead.

!!! warning "CBTF audio support"

    Before using audio or video in a Computer-Based Testing Facility (CBTF), check with your CBTF staff that its computers support audio playback.

Do not use PrairieLearn to host video files. It can make syncing your course and loading questions timeout. Instead, use an external service like YouTube to make your video content publicly accessible and then embed that video into your question.

For audio-only files, use [`pl-audio-player`](../elements/pl-audio-player.md).

## Embed a YouTube video

1. On a computer, open the video on YouTube.
2. Select **Share**, then **Embed**.
3. Copy the `<iframe>` HTML from the dialog.
4. Paste the HTML inside a `<pl-question-panel>` in your `question.html`, so the video appears only in the question prompt. Give the iframe a descriptive `title`.

For example, replace `VIDEO_ID` below with the ID from the copied embed code:

```html title="question.html"
<pl-question-panel>
  <iframe
    width="560"
    height="315"
    src="https://www.youtube.com/embed/VIDEO_ID"
    title="Description of the video"
    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
    referrerpolicy="strict-origin-when-cross-origin"
    allowfullscreen
  ></iframe>
</pl-question-panel>
```

Preview the question and confirm that the video plays in the environment students will use, including access to YouTube in your CBTF. See [YouTube's embedding instructions](https://support.google.com/youtube/answer/171780?hl=en) for more options.
