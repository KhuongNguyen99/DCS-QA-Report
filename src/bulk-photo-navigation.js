// Queue navigation never changes a photo's review status or upload state.
export function currentPendingPhotoIndex(items, preferredIndex) {
  return items[preferredIndex]?.status === "pending"
    ? preferredIndex : items.findIndex((item) => item.status === "pending");
}

export function adjacentPendingPhotoIndex(items, currentIndex, direction) {
  if (currentIndex < 0 || (direction !== -1 && direction !== 1)) return -1;
  for (let index = currentIndex + direction; index >= 0 && index < items.length; index += direction) {
    if (items[index].status === "pending") return index;
  }
  return -1;
}

// Preserve text editing, selection and modified shortcuts. At the corresponding
// edge of a name/caption, a plain arrow can move directly to the adjacent photo.
export function photoArrowDirection(event, field) {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return 0;
  const direction = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
  if (!direction) return 0;
  if (field && event.target === field) {
    if (field.selectionStart === null || field.selectionStart !== field.selectionEnd) return 0;
    if (direction < 0 ? field.selectionStart !== 0 : field.selectionEnd !== field.value.length) return 0;
  }
  return direction;
}
