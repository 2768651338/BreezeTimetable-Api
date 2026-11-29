<template><NuxtLayout :name="route.path==='/'?false:'default'"><NuxtPage /></NuxtLayout></template>
<script setup>const route=useRoute()</script>
