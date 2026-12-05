# Download sizes

Every episode render is made at full quality (1080p, about 10 Mbps: a 15-minute episode is ~1.1 GB). Many upload
destinations refuse that, so each render also makes smaller copies (`src/render/copies.ts`):

| Copy          | Height | Limit  | Video bitrate                                                              |
| ------------- | ------ | ------ | -------------------------------------------------------------------------- |
| Under 500 MB  | 1080p  | 500 MB | what the limit allows after 128 kbps audio, aimed 8% under, at most 8 Mbps |
| Under 400 MB  | 720p   | 400 MB | the same, at most 5 Mbps                                                   |
| Small preview | 540p   | 150 MB | the same, at most 1.5 Mbps                                                 |

- A copy is made only when the full file is over its limit, and only when it would get at least 300 kbps of video.
- Each copy is encoded from the finished file (H.264 `veryfast`, capped peaks, AAC 128 kbps, `+faststart`), then
  **measured**: one over its limit is made again 15% smaller, and dropped if still over. A copy that cannot be made
  never fails the render.
- Copies are ordinary `episode_render` video Assets (inserted with the render's own while it is verifying, which the
  existing render-worker insert policy allows: no migration), listed in `episode_renders.output.copies`, downloaded
  through `/api/assets/<id>?download=1`.
- A video made before copies existed shows **Make smaller download sizes**: a repeat render of the same edit, which
  reuses every cached part and only joins, encodes the copies and uploads.

Sizes are decimal (1 MB = 1,000,000 bytes), the stricter reading of an upload limit. Measured on episode 1 (15:14) at a
100 MB target with the planner's numbers: 91.8 MB, 127 s on 2 CPUs.
