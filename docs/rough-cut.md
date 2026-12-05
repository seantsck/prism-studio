# Rough cut

Professional animation locks timing before animating: the voices are recorded, and the boards are cut against them
(an animatic). Only then does anyone animate. Studio had the animatic, but it showed storyboard frames and sat at the
end of the sidebar, after filming. Now:

- **Sidebar:** "Rough cut" is the first item of **6 · Film**, before Clips. In an episode's tabs, "Animatic" is now
  "Rough cut".
- **What it shows:** each shot's **chosen picture** (the Production Frame its clip will be filmed from). A shot with
  no picture shows its storyboard frame. Each picture is held for the shot's length, with the recorded lines placed
  where they will play (`buildAnimaticTimeline`; the same timing rule as Film's clip lengths: lead-in, takes, gaps,
  tail). A chosen picture counts as approved.
- **What it warns about:** lines whose speaker is not in the shot (`offScreenLines`: a principal speaker's line on a
  shot without that Character). They play as a voice over the wrong picture. Episode 1 has 8. The same list appears
  on the Film page.
- **The Film page:** step 1 is now "Watch the rough cut, then approve the shots for filming", with a link.

Nothing is saved or charged. The persisted assembly is still the Episode Edit.
