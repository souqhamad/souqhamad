import type { MobileOperationContract } from './mobile-operation-types';

// Source anchors identify actions that share one endpoint and generic dispatcher.
// They locate existing client branches; they are not claims that a tap was tested.
const conversation = 'src/features/conversations/screens.tsx';
const listings = 'src/app/(tabs)/listings.tsx';
const listingVideo = 'src/features/marketplace/listing-video.tsx';
const binding = (file: string, sourceText: string, description: string) => ({ file, sourceText, description });
const anchors: Record<string, MobileOperationContract['actionEvidence']> = {
  'market.similar-cards': [binding('src/features/marketplace/listing-screen.tsx', '{ view: "similar" }', 'The detail GET uses view=similar for the separate similar-cards query.')],
  'listing.video': [
    binding(listingVideo, 'path, { play: 1 }', 'Resolve the public playback URL only when the viewer presses play.'),
    binding(listingVideo, 'action: "begin"', 'Reserve one upload using the selected file byte length.'),
    binding(listingVideo, 'action: "submit"', 'Submit the saved upload identity for server publication.'),
    binding(listingVideo, 'action: "cancel"', 'Cancel the customer\'s active upload by its identity.'),
    binding(listingVideo, 'action: "remove"', 'Remove the published clip by its identity.'),
  ],
  'listing.publish': [
    binding('src/features/listing-editor/screen.tsx', 'checkPublication: "1"', 'The preview checks publication eligibility when the seller presses publish.'),
    binding('src/features/listing-editor/screen.tsx', 'coordinator.enqueue(', 'The editor hands the submitted snapshot to the application-owned coordinator.'),
    binding('src/core/listing-publication.ts', '{ action: "publish" }', 'The coordinator uses the existing listing PATCH after verifying all selected images.')],
  'listing.pause': [binding(listings, 'action(menuListing, "pause")', 'My listings dispatches the pause action after confirmation.')],
  'listing.mark-sold': [binding(listings, 'action(menuListing, "mark_sold")', 'My listings dispatches the sold action after confirmation.')],
  'listing.delete': [binding(listings, 'action(menuListing, "delete")', 'My listings dispatches listing deletion after confirmation.')],
  'conversations.send-message': [binding(conversation, '{ body: text }', 'The message branch supplies body text to conversation POST.')],
  'conversations.delete-message-for-me': [binding(conversation, 'remove("for_me")', 'The shared delete_message dispatcher uses for_me.')],
  'conversations.delete-message-for-everyone': [binding(conversation, 'remove("for_everyone")', 'The shared delete_message dispatcher uses for_everyone.')],
  'conversations.share-contact': [binding(conversation, 'action: "share_contact"', 'The shared action dispatcher sends share_contact.')],
  'conversations.block-user': [binding(conversation, 'action: "block_user"', 'The shared action dispatcher sends block_user.')],
  'conversations.unblock-user': [binding(conversation, 'action: "unblock_user"', 'The shared action dispatcher sends unblock_user.')],
  'conversations.report-user': [binding(conversation, 'action: "report_user"', 'The shared action dispatcher sends report_user.')],
};

export function attachMobileActionBindings(contracts: MobileOperationContract[]): MobileOperationContract[] {
  return contracts.map(contract => ({ ...contract, actionEvidence: anchors[contract.id] ?? [] }));
}
